import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';

const context = vm.createContext({});
vm.runInContext(readFileSync(new URL('../src/index.js', import.meta.url), 'utf8'), context);
const plugin = context.meloxPlugin;

test('private message read only plans the caller-selected operation', async () => {
  const peer = '9007199254740993';
  const result = await plugin.privateMessageRead({action:'history', limit:200, peer});
  assert.equal(result.operation, 'history');
  assert.deepEqual(JSON.parse(result.payload), {userId:peer,limit:200,time:-1,total:'true'});
  const contacts = await plugin.privateMessageRead({action:'contacts', limit:10});
  assert.deepEqual(JSON.parse(contacts.payload), {offset:0,limit:10,order:true});
  for (const invalid of [{action:'history',limit:201,peer}, {action:'history',limit:1,peer:7},
    {action:'conversations',limit:1,peer}, {action:'send',limit:1,peer}]) {
    await assert.rejects(plugin.privateMessageRead(invalid), e => e.code === 'INVALID_ARGUMENT');
  }
});
