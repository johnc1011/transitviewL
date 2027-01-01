import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb';
import { applyMutation, type Mutation, type Stop } from './session.js';
import { recordDemand } from './realtime-demand.js';
import { CONFIG } from './config.js';

const SESSION_TTL_SEC = CONFIG.session.ttlSeconds;
const TOUCH_COALESCE_SEC = CONFIG.session.touchCoalesceSeconds;
const IMMEDIATE_WAKE_IDLE_SEC = CONFIG.session.immediateWakeIdleSeconds;

const defaultClient = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const defaultTable = process.env.SESSION_TABLE!;

type StoreDeps = {
  client?: { send(command: any): Promise<any> };
  table?: string;
  now?: () => number;
  signalDemand?: (immediate: boolean) => Promise<void>;
  initialItem?: Record<string, any>;
};

export async function updateSession(sessionId: string, stops?: Stop[], deps?: StoreDeps) {
  return mutateSession(sessionId, stops ? { type: 'sync', stops } : { type: 'touch' }, deps);
}

export async function mutateSession(sessionId: string, mutation: Mutation, deps: StoreDeps = {}) {
  const client = deps.client ?? defaultClient;
  const table = deps.table ?? defaultTable;
  const clock = deps.now ?? (() => Math.floor(Date.now() / 1000));
  const notifyDemand = deps.signalDemand ?? recordDemand;
  for (let attempt = 0; attempt < 8; attempt++) {
    const now = clock();
    let old: Record<string, any> | undefined;
    if (attempt === 0 && deps.initialItem !== undefined) {
      old = deps.initialItem;
    } else {
      const result = await client.send(new GetCommand({ TableName: table, Key: { sessionId }, ConsistentRead: true }));
      old = result.Item;
    }
    const active = Boolean(old && old.expiresAt > now);
    // Do not resurrect an expired session with an empty stops list during a background touch.
    if (mutation.type === 'touch' && !active) return null;
    const item = applyMutation(active ? { ...old } : { sessionId }, mutation);
    item.lastActive = now;
    item.expiresAt = now + SESSION_TTL_SEC;
    item.version = (old?.version ?? 0) + 1;
    try {
      await client.send(new PutCommand({
        TableName: table,
        Item: item,
        ConditionExpression: old ? '#v = :old' : 'attribute_not_exists(sessionId)',
        ...(old ? { ExpressionAttributeNames: { '#v': 'version' }, ExpressionAttributeValues: { ':old': old.version } } : {}),
      }));
      const immediate = !active || now - old!.lastActive >= IMMEDIATE_WAKE_IDLE_SEC;
      try {
        await notifyDemand(immediate);
      } catch (demandError) {
        if (mutation.type !== 'touch') throw demandError;
        console.warn('Background demand signal failed after session touch', demandError);
      }
      return item;
    } catch (err: any) {
      if (err.name !== 'ConditionalCheckFailedException' || attempt === 7) throw err;
    }
  }
  throw new Error('Session update exceeded retry limit');
}

// Always read shared session state; only coalesce the activity write, not stops.
export async function pollSession(sessionId: string, deps: StoreDeps = {}) {
  const client = deps.client ?? defaultClient;
  const table = deps.table ?? defaultTable;
  const clock = deps.now ?? (() => Math.floor(Date.now() / 1000));
  const now = clock();
  const result = await client.send(new GetCommand({ TableName: table, Key: { sessionId }, ConsistentRead: true }));
  if (!result.Item || result.Item.expiresAt <= now) return null;
  if (now - result.Item.lastActive >= TOUCH_COALESCE_SEC) {
    return await mutateSession(sessionId, { type: 'touch' }, { ...deps, initialItem: result.Item });
  }
  return result.Item;
}
