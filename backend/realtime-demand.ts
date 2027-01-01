import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import { DynamoDBDocumentClient, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { CONFIG } from './config.js';
const db = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const lambda = new LambdaClient({});
type Sender = { send(command: any): Promise<any> };

export async function signalDemand(client: Sender, invoker: Sender, table: string, collector: string, now: number, immediate = false) {
  const key = {id: CONFIG.storage.demandKeyId};
  const until = now + CONFIG.realtime.demandWakeCooldownSeconds;
  if (immediate) {
    // Fast path for cold startup: record lastActive, refreshAt, and wakeUntil in one DynamoDB round trip.
    let claimed = false;
    try {
      await client.send(new UpdateCommand({TableName:table, Key:key,
        UpdateExpression:'SET lastActive = :now, refreshAt = :now, wakeUntil = :until',
        ConditionExpression:'(attribute_not_exists(lastActive) OR lastActive <= :now) ' +
          'AND (attribute_not_exists(refreshAt) OR refreshAt <= :now) ' +
          'AND (attribute_not_exists(wakeUntil) OR wakeUntil <= :now)',
        ExpressionAttributeValues:{':now':now, ':until':until}}));
      claimed = true;
    } catch (error: any) {
      if (error.name !== 'ConditionalCheckFailedException') throw error;
    }
    if (claimed) {
      try {
        await invoker.send(new InvokeCommand({FunctionName:collector, InvocationType:'Event', Payload:Buffer.from('{"mode":"demand"}')}));
      } catch (error) {
        await client.send(new UpdateCommand({TableName:table, Key:key, UpdateExpression:'REMOVE wakeUntil',
          ConditionExpression:'wakeUntil = :until', ExpressionAttributeValues:{':until':until}})).catch(() => {});
        throw error;
      }
      return;
    }
  }
  try {
    await client.send(new UpdateCommand({TableName:table, Key:key,
      UpdateExpression:'SET lastActive = :now',
      ConditionExpression:'attribute_not_exists(lastActive) OR lastActive < :now',
      ExpressionAttributeValues:{':now':now}}));
  } catch (error: any) { if (error.name !== 'ConditionalCheckFailedException') throw error; }
  if (immediate) {
    try {
      await client.send(new UpdateCommand({TableName:table, Key:key,
        UpdateExpression:'SET refreshAt = :now',
        ConditionExpression:'attribute_not_exists(refreshAt) OR refreshAt < :now',
        ExpressionAttributeValues:{':now':now}}));
    } catch (error:any) { if(error.name !== 'ConditionalCheckFailedException') throw error; }
  }
  const wakeCondition = immediate
    ? 'attribute_not_exists(wakeUntil) OR wakeUntil <= :now'
    : '(attribute_not_exists(wakeUntil) OR wakeUntil <= :now) ' +
      'AND (attribute_not_exists(jobUntil) OR jobUntil <= :now)';
  try {
    await client.send(new UpdateCommand({TableName:table, Key:key,
      UpdateExpression:'SET wakeUntil = :until',
      ConditionExpression:wakeCondition,
      ExpressionAttributeValues:{':now':now, ':until':until}}));
  } catch (error: any) { if (error.name === 'ConditionalCheckFailedException') return; throw error; }
  try {
    await invoker.send(new InvokeCommand({FunctionName:collector, InvocationType:'Event', Payload:Buffer.from('{"mode":"demand"}')}));
  } catch (error) {
    await client.send(new UpdateCommand({TableName:table, Key:key, UpdateExpression:'REMOVE wakeUntil',
      ConditionExpression:'wakeUntil = :until', ExpressionAttributeValues:{':until':until}})).catch(() => {});
    throw error;
  }
}

export async function recordDemand(immediate = false) {
  if (!process.env.DEMAND_TABLE || !process.env.COLLECTOR_FUNCTION) throw new Error('Realtime demand is not configured');
  await signalDemand(db, lambda, process.env.DEMAND_TABLE, process.env.COLLECTOR_FUNCTION, Math.floor(Date.now()/1000), immediate);
}
