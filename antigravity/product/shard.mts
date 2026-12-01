// ADR-0435: one test file split across processes. ORKESTRA_TEST_SHARD="k/n" registers every n-th test starting
// from the k-th; unset, the file runs whole. test-shards/ holds one entry per shard for `npm test`.
import {test as nodeTest} from 'node:test';

const [k, n] = (process.env.ORKESTRA_TEST_SHARD ?? '1/1').split('/').map(Number);
let index = 0;
export const test = ((...args: any[]) => index++ % n === k - 1 ? (nodeTest as any)(...args) : undefined) as typeof nodeTest;
