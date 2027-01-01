import test from 'node:test';
import assert from 'node:assert/strict';
import { signalDemand } from '../backend-build/realtime-demand.js';
import { snapshotStatus } from '../backend-build/realtime-status.js';

test('heartbeat durably records demand and asynchronously starts collector', async () => {
  const calls = [];
  const db = {send: async c => {calls.push(c.input); return {};}};
  const lambda = {send: async c => {calls.push(c.input); return {};}};
  await signalDemand(db, lambda, 'demand', 'collector', 1000);
  assert.equal(calls[0].ExpressionAttributeValues[':now'], 1000);
  assert.equal(calls[1].ExpressionAttributeValues[':until'], 1002);
  assert.equal(calls[2].InvocationType, 'Event');
  assert.deepEqual(JSON.parse(calls[2].Payload), {mode:'demand'});
});

test('fresh session records immediate refresh and wakes in one DynamoDB update on the fast path', async () => {
  const calls=[];
  const invoked=[];
  await signalDemand(
    {send:async c=>{calls.push(c.input); return {};}},
    {send:async c=>{invoked.push(c.input); return {};}},
    'd','c',1000,true);
  assert.equal(calls.length, 1);
  assert.match(calls[0].UpdateExpression, /lastActive = :now/);
  assert.match(calls[0].UpdateExpression, /refreshAt = :now/);
  assert.match(calls[0].UpdateExpression, /wakeUntil = :until/);
  assert.doesNotMatch(calls[0].ConditionExpression, /jobUntil/);
  assert.equal(invoked.length, 1);
});

test('fresh session records immediate refresh even when wake invocation is coalesced', async () => {
  const calls=[];
  const db={send:async c=>{
    calls.push(c.input);
    // Combined fast path fails because wakeUntil is held; final fallback wakeUntil update also fails.
    if (calls.length === 1 || calls.length === 4) throw Object.assign(new Error(),{name:'ConditionalCheckFailedException'});
    return {};
  }};
  await signalDemand(db,{send:async()=>assert.fail('coalesced wake')},'d','c',1000,true);
  assert.match(calls[2].UpdateExpression,/refreshAt/);
  assert.equal(calls[2].ExpressionAttributeValues[':now'],1000);
});

test('ordinary heartbeat does not request an extra feed check and skips wake while collector is active', async () => {
  const calls=[];
  await signalDemand({send:async c=>{calls.push(c.input);return {};}},{send:async()=>({})},'d','c',1000,false);
  assert.equal(calls.some(c=>c.UpdateExpression?.includes('refreshAt')),false);
  assert.match(calls[1].ConditionExpression, /jobUntil <= :now/);
  assert.doesNotMatch(calls[1].ConditionExpression, /supervisorUntil/);
});

test('immediate wake still bypasses active jobUntil to preempt delayed collection', async () => {
  const calls=[];
  await signalDemand({send:async c=>{calls.push(c.input);return {};}},{send:async()=>({})},'d','c',1000,true);
  assert.match(calls[0].ConditionExpression, /wakeUntil <= :now/);
  assert.doesNotMatch(calls[0].ConditionExpression, /jobUntil/);
});

test('concurrent heartbeat throttle avoids duplicate invocation', async () => {
  let count = 0;
  const db = {send: async () => {if (++count === 2) throw Object.assign(new Error(), {name:'ConditionalCheckFailedException'}); return {};}};
  await signalDemand(db, {send: async () => assert.fail('duplicate invoke')}, 'd', 'c', 1000);
});

test('failed invocation releases wake throttle for retry', async () => {
  const calls = [];
  const db = {send: async c => {calls.push(c.input); return {};}};
  await assert.rejects(signalDemand(db, {send: async () => {throw new Error('invoke failed');}}, 'd', 'c', 1000));
  assert.equal(calls.length, 3);
  assert.match(calls[2].UpdateExpression, /REMOVE/);
});

test('status marks old feed stale even after successful recent 304', () => {
  const value = snapshotStatus({feeds:{positions:{raw:{},feedTimestamp:1000,lastSuccessfulCheck:1400}}}, 1400);
  assert.equal(value.feeds.positions.status, 'stale');
  assert.equal(value.feeds.trips.status, 'unavailable');
  assert.equal('raw' in value.feeds.positions, false);
});
