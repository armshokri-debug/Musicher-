import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mergeFamilies} from '../public/platform/merge.js';

const rec=(key,family,updatedAt,deviceId,data,deleted=false)=>({key,family,rev:{updatedAt,deviceId},data,deleted});

test('completed family unions completions and honours newer tombstones',()=>{
  const local={ 'completed:piano:1':rec('completed:piano:1','completed',100,'a',{done:true}),
                'completed:piano:2':rec('completed:piano:2','completed',100,'a',{done:true}) };
  const server={ 'completed:piano:2':rec('completed:piano:2','completed',200,'b',{done:true}),
                 'completed:piano:3':rec('completed:piano:3','completed',100,'a',{done:true},true) };
  const merged=mergeFamilies(local,server);
  assert.equal(merged['completed:piano:1'].deleted,false);
  assert.equal(merged['completed:piano:2'].rev.updatedAt,200);
  assert.equal(merged['completed:piano:3'].deleted,true);
  // A tombstone older than the live record does not remove it.
  const staleTomb={ 'completed:piano:1':rec('completed:piano:1','completed',50,'z',{},true) };
  assert.equal(mergeFamilies(local,staleTomb)['completed:piano:1'].deleted,false);
});

test('review family keeps latest review, and the higher interval on the same day',()=>{
  const local={ 'review:piano:1':rec('review:piano:1','review',100,'a',{lastReviewed:'2026-01-01',intervalIdx:2}) };
  const later={ 'review:piano:1':rec('review:piano:1','review',100,'a',{lastReviewed:'2026-02-01',intervalIdx:0}) };
  assert.equal(mergeFamilies(local,later)['review:piano:1'].data.lastReviewed,'2026-02-01');
  const sameDay={ 'review:piano:1':rec('review:piano:1','review',100,'a',{lastReviewed:'2026-01-01',intervalIdx:5}) };
  assert.equal(mergeFamilies(local,sameDay)['review:piano:1'].data.intervalIdx,5);
  assert.equal(mergeFamilies(sameDay,local)['review:piano:1'].data.intervalIdx,5);
});

test('score family keeps the higher best test, tie by later play',()=>{
  const local={ 'score:7':rec('score:7','score',100,'a',{bestTest:70,lastPlayed:'2026-01-01T10:00:00Z'}) };
  const better={ 'score:7':rec('score:7','score',50,'b',{bestTest:90,lastPlayed:'2026-01-01T08:00:00Z'}) };
  assert.equal(mergeFamilies(local,better)['score:7'].data.bestTest,90);
  const tieLater={ 'score:7':rec('score:7','score',50,'b',{bestTest:70,lastPlayed:'2026-01-02T08:00:00Z'}) };
  assert.equal(mergeFamilies(local,tieLater)['score:7'].data.lastPlayed,'2026-01-02T08:00:00Z');
});

test('setting family is last-writer-wins by revision',()=>{
  const local={ 'setting:theme':rec('setting:theme','setting',100,'a',{value:'light'}) };
  const server={ 'setting:theme':rec('setting:theme','setting',200,'b',{value:'dark'}) };
  // Argument order cannot matter: the newer revision always wins.
  assert.equal(mergeFamilies(local,server)['setting:theme'].data.value,'dark');
  assert.equal(mergeFamilies(server,local)['setting:theme'].data.value,'dark');
});

test('assignment family is server-authoritative',()=>{
  const local={ 'assignment:x':rec('assignment:x','assignment',100,'a',{lessonId:3}) };
  const server={ 'assignment:x':rec('assignment:x','assignment',50,'b',{lessonId:9}) };
  assert.equal(mergeFamilies(local,server)['assignment:x'].data.lessonId,9);
});

test('unknown families and malformed records are ignored',()=>{
  const local={ 'ghost:x':rec('ghost:x','ghost',100,'a',{v:1}),
                'bad:x':{key:'bad:x'} };
  assert.deepEqual(mergeFamilies(local,{}),{});
});

test('two tombstones stay deleted',()=>{
  const a={ 'completed:piano:1':rec('completed:piano:1','completed',100,'a',{done:true},true) };
  const b={ 'completed:piano:1':rec('completed:piano:1','completed',50,'b',{done:true},true) };
  assert.equal(mergeFamilies(a,b)['completed:piano:1'].deleted,true);
  assert.equal(mergeFamilies(b,a)['completed:piano:1'].deleted,true);
});

test('merging is idempotent',()=>{
  const a={ 'completed:piano:1':rec('completed:piano:1','completed',100,'a',{done:true}),
            'review:piano:1':rec('review:piano:1','review',100,'a',{lastReviewed:'2026-01-01',intervalIdx:1}),
            'score:7':rec('score:7','score',100,'a',{bestTest:70,lastPlayed:''}),
            'setting:theme':rec('setting:theme','setting',100,'a',{value:'light'}) };
  const b={ 'review:piano:1':rec('review:piano:1','review',200,'b',{lastReviewed:'2026-02-01',intervalIdx:0}),
            'score:7':rec('score:7','score',50,'b',{bestTest:90,lastPlayed:''}),
            'completed:piano:2':rec('completed:piano:2','completed',100,'b',{done:true},true) };
  const once=mergeFamilies(a,b);
  const twice=mergeFamilies(once,b);
  assert.deepEqual(twice,once);
  // And the other side merges to the same outcome (deterministic order).
  const reversed=mergeFamilies({},mergeFamilies(b,a));
  assert.deepEqual(reversed,once);
});
