/**
 * Contract path for the mock X server.
 *
 * The implementation lives in `test/mock-x-server.mjs` (owned by the mock
 * workstream and exercised by `test/mock-contract.test.mjs`). This module only
 * re-exports it so `mock/server.mjs` — the path named in docs/api-contract.md —
 * keeps working for anything that imports the mock as a library.
 * @module dsh-x-studio/mock/server
 */

export { startMockServer, loadFixtures, createMockApp } from '../test/mock-x-server.mjs'
