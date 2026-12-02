// Sample War Room graph, only loaded when VITE_MOCK_SEED=true (dev only)
import { daysAgo } from '../utils';

export function createWarRoom() {
  const n = (id, type, label, extra = {}) => ({ id, type, label, target: 'example.com', severity: null, status: null, evidence: '', fileIds: [], chatId: null, createdAt: daysAgo(1), updatedAt: daysAgo(1), ...extra });
  const nodes = [
    n('node_root', 'asset', 'example.com'),
    n('node_api', 'asset', 'api.example.com'),
    n('node_auth', 'asset', 'auth.example.com'),
    n('node_login', 'endpoint', '/login'),
    n('node_inv', 'endpoint', '/v1/invoices/{id}'),
    n('node_nginx', 'tech', 'nginx 1.18'),
    n('node_redirect', 'finding', 'Open redirect on /login', { severity: 'low', status: 'confirmed', evidence: 'GET /login?next=//evil.test returns 302 to //evil.test' }),
    n('node_token', 'finding', 'OAuth code in Referer', { severity: 'medium', status: 'confirmed', evidence: 'Code is sent in the Referer header to the redirect target' }),
    n('node_idor', 'finding', 'IDOR on invoices', { severity: 'high', status: 'suspected', evidence: 'User A reads invoice 2 that belongs to user B' }),
  ];
  const e = (from, to, relation) => ({ id: `edge_${from}_${to}`, from, to, relation });
  const edges = [
    e('node_root', 'node_api', 'hosts'), e('node_root', 'node_auth', 'hosts'), e('node_auth', 'node_login', 'exposes'), e('node_api', 'node_inv', 'exposes'),
    e('node_api', 'node_nginx', 'uses'), e('node_login', 'node_redirect', 'affects'), e('node_auth', 'node_token', 'affects'), e('node_inv', 'node_idor', 'affects'),
    e('node_redirect', 'node_token', 'chains_with'),
  ];
  const chains = [{ id: 'chain_1', title: 'Open redirect + OAuth code leak = account takeover', steps: ['node_redirect', 'node_token'], impact: 'An attacker can steal a login code and sign in as the victim.', rationale: '', severity: 'critical', status: 'proposed', createdAt: daysAgo(1) }];
  return { nodes, edges, chains };
}
