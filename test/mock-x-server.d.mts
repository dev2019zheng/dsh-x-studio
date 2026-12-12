/**
 * Types for the shared mock X server (`test/mock-x-server.mjs`).
 *
 * The implementation is plain JavaScript and is owned by the mock workstream;
 * this declaration exists so the host tests can import it under
 * `strict` without weakening the tsconfig. It describes only what the host
 * tests touch — see the module itself for the full surface.
 * @module dsh-x-studio/test/mock-x-server
 */

/** One fixture account or user. */
export interface MockUser {
  id: string
  username: string
  name: string
}

/** Counters the mock exposes through `/__mock/state`. */
export interface MockCounts {
  requests: number
  data_requests: number
  created_posts: number
  server_errors_left: number
  rate_limited_fired: boolean
}

/** Served fixtures. */
export interface MockFixtures {
  account: MockUser
  users: MockUser[]
  timeline: Array<{ id: string; text: string }>
  meta: { version: string; account: string; posts: number; users: number; timeline: number }
}

/** The `/__mock/state` document. */
export interface MockSnapshot {
  ok: boolean
  scenario: string
  counts: MockCounts
  rate_usage: Record<string, number>
  fixtures: MockFixtures['meta']
  endpoints: string[]
}

/** A running mock server. */
export interface MockServer {
  url: string
  host: string
  port: number
  server: import('node:http').Server
  state: { scenario: string }
  fixtures: MockFixtures
  reset: () => MockSnapshot
  setScenario: (scenario: string) => MockSnapshot
  snapshot: () => MockSnapshot
  close: () => Promise<void>
}

/** Options accepted by {@link startMockServer}. */
export interface MockOptions {
  port?: number
  host?: string
  scenario?: string
  slowMs?: number
  rotateRefresh?: boolean
  quiet?: boolean
}

/** Load `fixtures/*.json` into memory. */
export function loadFixtures(): MockFixtures

/** Build the mock application without listening. */
export function createMockApp(options?: MockOptions): {
  handle: (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => void
  state: { scenario: string }
  fixtures: MockFixtures
  reset: () => MockSnapshot
  setScenario: (scenario: string) => MockSnapshot
  snapshot: () => MockSnapshot
}

/** Start the mock on a real socket (pass `port: 0` for an ephemeral port). */
export function startMockServer(options?: MockOptions): Promise<MockServer>
