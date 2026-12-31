export const mainPatterns = [
  'tests/unit/frontend/protocol-client/{bridge-policy,standby,boot-*,rpc,hub-session-recovery}.test.ts',
  'tests/unit/contracts/wire/{direct,workbench-assets,host-origin,relay-codec}.test.ts',
  'tests/unit/server/nodes/{direct-host,direct-mdns,direct-network,workbench,delta-batch}.test.ts',
  'tests/unit/server/rpc-dispatcher/{management-view,workbench-reads}.test.ts',
  'tests/unit/frontend/protocol-client/direct-browser.test.ts',
  'tests/unit/core/bot/task-instructions.test.ts',
  'tests/module/server/auth/*.test.ts',
  'tests/unit/server/{bootstrap/bot-sync,rpc-dispatcher/terminal-control}.test.ts',
  'tests/unit/agent-adapters/event-normalizer/line-parser.test.ts',
  'tests/unit/frontend/{state-connection/lan-connection,state-connection/retry-budget,app-shell/session-sync,protocol-client/host,state-agents/*}.test.ts',
  'tests/{unit,module}/core/{workspace/directories,storage/*,worker/*,task/*}.test.ts'
]
