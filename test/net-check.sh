#!/usr/bin/env bash
# Phase 1: Network connectivity checks
# Verifies containers can reach each other and services behave as expected
# before any application logic is built.
#
# Usage: ./net-check.sh [--no-build] [--no-teardown]

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"         # the-new-claw root
NCG_ROOT="$(cd "$(dirname "$0")/../../ncg" && pwd)"          # sibling ncg repo
PERMIT_ROOT="$(cd "$(dirname "$0")/../../permit-crab" && pwd)"  # sibling permit-crab repo
TEST_DIR="$(cd "$(dirname "$0")" && pwd)"
COMPOSE="docker compose -f $TEST_DIR/docker-compose.test.yml"
PASS=0
FAIL=0

# ── colours ──────────────────────────────────────────────────────────────────
GREEN='\033[0;32m'; RED='\033[0;31m'; YELLOW='\033[1;33m'; NC='\033[0m'
ok()   { echo -e "${GREEN}  ✓ $*${NC}"; PASS=$((PASS+1)); }
fail() { echo -e "${RED}  ✗ $*${NC}"; FAIL=$((FAIL+1)); }
info() { echo -e "${YELLOW}▶ $*${NC}"; }

# ── flags ─────────────────────────────────────────────────────────────────────
BUILD=true
TEARDOWN=true
for arg in "$@"; do
  case $arg in
    --no-build)    BUILD=false ;;
    --no-teardown) TEARDOWN=false ;;
  esac
done

# ── helpers ───────────────────────────────────────────────────────────────────
# exec_curl CONTAINER URL [extra curl args...]
# Returns the HTTP status code; prints response body to stderr on failure.
exec_curl() {
  local container=$1 url=$2; shift 2
  docker exec "$container" curl -s -o /tmp/curl_body -w '%{http_code}' \
    --max-time 5 "$@" "$url" 2>/dev/null
}

# exec_curl_body CONTAINER URL [extra curl args...]
# Returns the response body.
exec_curl_body() {
  local container=$1 url=$2; shift 2
  docker exec "$container" curl -s --max-time 5 "$@" "$url" 2>/dev/null
}

# wait_healthy CONTAINER MAX_SECONDS
wait_healthy() {
  local container=$1 max=$2 i=0
  while ! docker inspect --format='{{.State.Running}}' "$container" 2>/dev/null | grep -q true; do
    ((i++)); [[ $i -ge $max ]] && { echo "timeout waiting for $container"; return 1; }
    sleep 1
  done
}

# ── build ─────────────────────────────────────────────────────────────────────
if $BUILD; then
  info "Building images..."
  echo "  → echo-server"
  docker build -q -t echo-server:latest "$REPO_ROOT/echo-server" > /dev/null
  echo "  → permit-crab"
  (cd "$PERMIT_ROOT" && npm run build > /dev/null 2>&1)
  docker build -q \
    --build-arg HTTP_PROXY=http://host.docker.internal:3128 \
    --build-arg HTTPS_PROXY=http://host.docker.internal:3128 \
    --build-arg NO_PROXY=localhost,127.0.0.1 \
    -t permit-crab:latest "$PERMIT_ROOT" > /dev/null
  echo "  → ncg-proxy"
  (cd "$NCG_ROOT" && npm run build > /dev/null 2>&1)
  docker build -q \
    --build-arg HTTP_PROXY=http://host.docker.internal:3128 \
    --build-arg HTTPS_PROXY=http://host.docker.internal:3128 \
    --build-arg NO_PROXY=localhost,127.0.0.1 \
    -t ncg-proxy:latest "$NCG_ROOT" > /dev/null
  ok "Images built"
fi

# ── start stack ───────────────────────────────────────────────────────────────
info "Starting test stack..."
$COMPOSE down -v --remove-orphans 2>/dev/null || true
$COMPOSE up -d 2>/dev/null

info "Waiting for containers to be running..."
wait_healthy test-ncg-proxy 15
wait_healthy test-echo-server 10
wait_healthy test-permit-crab 15
wait_healthy test-netcheck 10
ok "All containers running"

# ── check 1: ncg-proxy health ─────────────────────────────────────────────────
info "Check 1: ncg-proxy /health reachable from netcheck"
status=$(exec_curl test-netcheck http://ncg-proxy:3100/health)
if [[ "$status" == "200" ]]; then
  ok "ncg-proxy /health → HTTP $status"
else
  fail "ncg-proxy /health → HTTP $status (expected 200)"
fi

# ── check 2: echo-server reachable, no token → 401 ───────────────────────────
info "Check 2: echo-server returns 401 without token"
status=$(exec_curl test-netcheck http://echo-server:8080/test)
if [[ "$status" == "401" ]]; then
  ok "echo-server without token → HTTP $status"
else
  fail "echo-server without token → HTTP $status (expected 401)"
fi

# ── check 3: echo-server accepts correct token → 200 ─────────────────────────
info "Check 3: echo-server returns 200 with correct token"
status=$(exec_curl test-netcheck http://echo-server:8080/test \
  -H "Authorization: Bearer test-token-123")
if [[ "$status" == "200" ]]; then
  ok "echo-server with token → HTTP $status"
else
  fail "echo-server with token → HTTP $status (expected 200)"
fi

# ── check 4: echo-server rejects wrong token → 401 ───────────────────────────
info "Check 4: echo-server returns 401 with wrong token"
status=$(exec_curl test-netcheck http://echo-server:8080/test \
  -H "Authorization: Bearer wrong-token")
if [[ "$status" == "401" ]]; then
  ok "echo-server with wrong token → HTTP $status"
else
  fail "echo-server with wrong token → HTTP $status (expected 401)"
fi

# ── check 5: ncg-proxy API — create a session ─────────────────────────────────
info "Check 5: ncg-proxy can create a session"
body=$(exec_curl_body test-netcheck http://ncg-proxy:3100/api/sessions \
  -X POST -H "Content-Type: application/json" \
  -d '{"name":"net-check-session"}')
session_id=$(echo "$body" | docker exec -i test-netcheck sh -c \
  'cat | grep -o "\"id\":\"[^\"]*\"" | cut -d\" -f4' 2>/dev/null || true)
if [[ -n "$session_id" ]]; then
  ok "Created session: $session_id"
else
  fail "Could not create NCG session (response: $body)"
fi

# ── check 6: ncg-proxy API — list sessions ────────────────────────────────────
info "Check 6: ncg-proxy GET /api/sessions returns list"
status=$(exec_curl test-netcheck http://ncg-proxy:3100/api/sessions)
if [[ "$status" == "200" ]]; then
  ok "GET /api/sessions → HTTP $status"
else
  fail "GET /api/sessions → HTTP $status (expected 200)"
fi

# ── check 7: ncg-proxy API — list routes ─────────────────────────────────────
info "Check 7: ncg-proxy GET /api/routes returns default routes"
body=$(exec_curl_body test-netcheck http://ncg-proxy:3100/api/routes)
if echo "$body" | grep -q "anthropic"; then
  ok "Default 'anthropic' route present"
else
  fail "Default 'anthropic' route missing (response: $body)"
fi

# ── check 8: ncg-proxy forwards to echo-server with path route ────────────────
info "Check 8: ncg-proxy reverse-proxy route to echo-server (no session/token)"
# Create a reverse route to the echo-server
route_body=$(exec_curl_body test-netcheck http://ncg-proxy:3100/api/routes \
  -X POST -H "Content-Type: application/json" \
  -d '{"name":"echo","type":"reverse","path_prefix":"/echo","upstream_url":"http://echo-server:8080"}')
route_id=$(echo "$route_body" | docker exec -i test-netcheck sh -c \
  'cat | grep -o "\"id\":\"[^\"]*\"" | cut -d\" -f4' 2>/dev/null || true)

if [[ -n "$route_id" ]]; then
  ok "Created echo route: $route_id"

  # Wildcard session (policy=allow by default) — expect 401 from echo-server (no injector yet)
  status=$(exec_curl test-netcheck http://ncg-proxy:3100/echo/test)
  if [[ "$status" == "401" ]]; then
    ok "Request through NCG with no injector → HTTP $status (echo-server rejected, proxy passed through)"
  elif [[ "$status" == "403" ]]; then
    ok "Request through NCG with no injector → HTTP $status (NCG blocked — default policy deny)"
  else
    fail "Request through NCG with no injector → HTTP $status (expected 401 or 403)"
  fi
else
  fail "Could not create echo route (response: $route_body)"
fi

# ── check 9: ncg-proxy injects token with injector assigned ───────────────────
info "Check 9: ncg-proxy injects token when injector assigned to session"
if [[ -n "$session_id" && -n "$route_id" ]]; then
  # Create injector
  inj_body=$(exec_curl_body test-netcheck http://ncg-proxy:3100/api/injectors \
    -X POST -H "Content-Type: application/json" \
    -d "{\"name\":\"echo-token\",\"route_name\":\"echo\",\"inject_header\":\"Authorization\",\"inject_value\":\"Bearer test-token-123\"}")
  inj_name=$(echo "$inj_body" | docker exec -i test-netcheck sh -c \
    'cat | grep -o "\"name\":\"[^\"]*\"" | head -1 | cut -d\" -f4' 2>/dev/null || true)

  if [[ -n "$inj_name" ]]; then
    ok "Created injector: $inj_name"

    # Assign injector to session
    assign_status=$(exec_curl test-netcheck \
      "http://ncg-proxy:3100/api/injectors/echo-token/assignments" \
      -X POST -H "Content-Type: application/json" \
      -d "{\"session_id\":\"$session_id\"}")

    # Register our netcheck container IP as that session
    netcheck_ip=$(docker inspect test-netcheck \
      --format='{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}')
    exec_curl test-netcheck "http://ncg-proxy:3100/api/sessions/$session_id" \
      -X PATCH -H "Content-Type: application/json" \
      -d "{\"container_ip\":\"$netcheck_ip\",\"status\":\"active\"}" > /dev/null

    ok "Registered netcheck IP $netcheck_ip as session $session_id"

    # Now request through proxy — NCG should inject the token
    status=$(exec_curl test-netcheck http://ncg-proxy:3100/echo/test)
    if [[ "$status" == "200" ]]; then
      ok "Request through NCG with injector → HTTP $status (token injected successfully!)"
    else
      fail "Request through NCG with injector → HTTP $status (expected 200)"
    fi
  else
    fail "Could not create injector (response: $inj_body)"
  fi
else
  info "Skipping check 9 (session or route creation failed earlier)"
fi

# ── check 10: create a port route (auto-assigned port) ───────────────────────
info "Check 10: create a port route to echo-server"
port_route_body=$(exec_curl_body test-netcheck http://ncg-proxy:3100/api/routes \
  -X POST -H "Content-Type: application/json" \
  -d '{"name":"echo-port","type":"port","upstream_url":"http://echo-server:8080","description":"echo via port"}')
port_route_id=$(echo "$port_route_body" | docker exec -i test-netcheck sh -c \
  'cat | grep -o "\"id\":\"[^\"]*\"" | cut -d\" -f4' 2>/dev/null || true)
assigned_port=$(echo "$port_route_body" | docker exec -i test-netcheck sh -c \
  'cat | grep -o "\"port\":[0-9]*" | cut -d: -f2' 2>/dev/null || true)

if [[ -n "$port_route_id" && -n "$assigned_port" ]]; then
  ok "Port route created: id=$port_route_id port=$assigned_port"
else
  fail "Could not create port route (response: $port_route_body)"
fi

# ── check 11: port route is reachable on assigned port ────────────────────────
info "Check 11: port :$assigned_port reachable from netcheck (no injector → 403)"
if [[ -n "$assigned_port" ]]; then
  sleep 0.5  # give NCG a moment to bind the new port
  status=$(exec_curl test-netcheck "http://ncg-proxy:${assigned_port}/test")
  if [[ "$status" == "403" ]]; then
    ok "Port :$assigned_port with no permission → HTTP $status"
  else
    fail "Port :$assigned_port with no permission → HTTP $status (expected 403)"
  fi
else
  info "Skipping check 11 (port route creation failed)"
fi

# ── check 12: assign injector to session on port route ────────────────────────
info "Check 12: assign injector to session for port route"
if [[ -n "$port_route_id" && -n "$session_id" ]]; then
  # Create injector for port route
  port_inj_body=$(exec_curl_body test-netcheck http://ncg-proxy:3100/api/injectors \
    -X POST -H "Content-Type: application/json" \
    -d "{\"name\":\"echo-port-token\",\"route_name\":\"echo-port\",\"inject_header\":\"Authorization\",\"inject_value\":\"Bearer test-token-123\"}")
  port_inj_name=$(echo "$port_inj_body" | docker exec -i test-netcheck sh -c \
    'cat | grep -o "\"name\":\"[^\"]*\"" | head -1 | cut -d\" -f4' 2>/dev/null || true)

  if [[ -n "$port_inj_name" ]]; then
    ok "Created port injector: $port_inj_name"

    exec_curl test-netcheck \
      "http://ncg-proxy:3100/api/injectors/echo-port-token/assignments" \
      -X POST -H "Content-Type: application/json" \
      -d "{\"session_id\":\"$session_id\"}" > /dev/null

    ok "Assigned port injector to session $session_id"
  else
    fail "Could not create port injector (response: $port_inj_body)"
  fi
else
  info "Skipping check 12 (session or port route missing)"
fi

# ── check 13: port route injects token → 200 ─────────────────────────────────
info "Check 13: request on port :$assigned_port injects token → 200"
if [[ -n "$assigned_port" && -n "$session_id" ]]; then
  status=$(exec_curl test-netcheck "http://ncg-proxy:${assigned_port}/test")
  if [[ "$status" == "200" ]]; then
    ok "Port :$assigned_port with injector → HTTP $status (token injected via port!)"
  else
    fail "Port :$assigned_port with injector → HTTP $status (expected 200)"
  fi
else
  info "Skipping check 13 (earlier checks failed)"
fi

# ── permit-crab service checks ────────────────────────────────────────────────

# Check 14: permit agent API health reachable from netcheck (on internal net)
info "Check 14: permit agent API reachable on test-net (port 5000)"
sleep 1  # give permit a moment to start
status=$(exec_curl test-netcheck http://permit-crab:5000/health)
if [[ "$status" == "200" ]]; then
  ok "permit agent API /health → HTTP $status"
else
  fail "permit agent API /health → HTTP $status (expected 200)"
fi

# Check 15: permit admin API health reachable from netcheck (on internal net)
info "Check 15: permit admin API reachable on test-net (port 5001)"
status=$(exec_curl test-netcheck http://permit-crab:5001/health)
if [[ "$status" == "200" ]]; then
  ok "permit admin API /health → HTTP $status"
else
  fail "permit admin API /health → HTTP $status (expected 200)"
fi

# Check 16: permit admin API NOT reachable from host on port 5000 (agent-facing is internal only)
info "Check 16: permit agent port 5000 is NOT mapped to host"
host_status=$(curl -s -o /dev/null -w '%{http_code}' --max-time 2 http://localhost:5000/health 2>/dev/null; true)
if [[ "$host_status" == "000" ]]; then
  ok "port 5000 unreachable from host (correct — agent-only)"
else
  fail "port 5000 reachable from host (HTTP $host_status) — should be internal only"
fi

# Check 17: agent submits a permission request
info "Check 17: agent (via netcheck) submits permission request to permit"
# First create a fresh session for this phase and register netcheck's IP
session2_body=$(exec_curl_body test-netcheck http://ncg-proxy:3100/api/sessions \
  -X POST -H "Content-Type: application/json" -d '{"name":"permit-test-session"}')
session2_id=$(echo "$session2_body" | docker exec -i test-netcheck sh -c \
  'cat | grep -o "\"id\":\"[^\"]*\"" | cut -d\" -f4' 2>/dev/null || true)
netcheck_ip=$(docker inspect test-netcheck \
  --format='{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}')
if [[ -n "$session2_id" ]]; then
  exec_curl test-netcheck "http://ncg-proxy:3100/api/sessions/$session2_id" \
    -X PATCH -H "Content-Type: application/json" \
    -d "{\"container_ip\":\"$netcheck_ip\",\"status\":\"active\"}" > /dev/null
  ok "Created session $session2_id for permit test (IP $netcheck_ip)"
else
  fail "Could not create session for permit test"
fi

permit_req_body=$(exec_curl_body test-netcheck http://permit-crab:5000/requests \
  -X POST -H "Content-Type: application/json" \
  -d "{
    \"service_name\": \"Echo Server\",
    \"upstream_url\": \"http://echo-server:8080\",
    \"description\": \"Need to test the echo endpoint\",
    \"required_headers\": [{
      \"name\": \"Authorization\",
      \"description\": \"Bearer token for echo server\",
      \"example\": \"Bearer test-token-123\"
    }]
  }")
permit_req_id=$(echo "$permit_req_body" | docker exec -i test-netcheck sh -c \
  'cat | grep -o "\"id\":\"[^\"]*\"" | cut -d\" -f4' 2>/dev/null || true)
permit_status=$(echo "$permit_req_body" | docker exec -i test-netcheck sh -c \
  'cat | grep -o "\"status\":\"[^\"]*\"" | cut -d\" -f4' 2>/dev/null || true)

if [[ -n "$permit_req_id" && "$permit_status" == "pending" ]]; then
  ok "Permission request submitted: $permit_req_id (status: $permit_status)"
else
  fail "Permission request failed (response: $permit_req_body)"
fi

# Check 18: request appears in admin API pending list
info "Check 18: request appears in admin API"
admin_list=$(exec_curl_body test-netcheck "http://permit-crab:5001/api/requests?status=pending")
if echo "$admin_list" | grep -q "$permit_req_id"; then
  ok "Request $permit_req_id visible in admin pending list"
else
  fail "Request $permit_req_id not in admin list (response: $admin_list)"
fi

# Check 19: test harness approves the request via admin API
info "Check 19: test harness approves request with token"
approve_body=$(exec_curl_body test-netcheck "http://permit-crab:5001/api/requests/$permit_req_id/approve" \
  -X POST -H "Content-Type: application/json" \
  -d '{"header_values": {"Authorization": "Bearer test-token-123"}}')
approve_ok=$(echo "$approve_body" | docker exec -i test-netcheck sh -c \
  'cat | grep -o "\"ok\":true"' 2>/dev/null || true)
approved_port=$(echo "$approve_body" | docker exec -i test-netcheck sh -c \
  'cat | grep -o "\"port\":[0-9]*" | cut -d: -f2' 2>/dev/null || true)

if [[ "$approve_ok" == '"ok":true' && -n "$approved_port" ]]; then
  ok "Request approved — port $approved_port assigned"
else
  fail "Approval failed (response: $approve_body)"
fi

# Check 20: agent polls request status and gets approved + port
info "Check 20: agent polls request status → approved with port"
poll_body=$(exec_curl_body test-netcheck "http://permit-crab:5000/requests/$permit_req_id")
poll_status=$(echo "$poll_body" | docker exec -i test-netcheck sh -c \
  'cat | grep -o "\"status\":\"[^\"]*\"" | cut -d\" -f4' 2>/dev/null || true)
poll_port=$(echo "$poll_body" | docker exec -i test-netcheck sh -c \
  'cat | grep -o "\"port\":[0-9]*" | cut -d: -f2' 2>/dev/null || true)

if [[ "$poll_status" == "approved" && -n "$poll_port" ]]; then
  ok "Agent poll → status=$poll_status port=$poll_port"
else
  fail "Agent poll failed (response: $poll_body)"
fi

# Check 21: agent uses the assigned port to reach echo-server via NCG (token injected)
info "Check 21: agent uses port $poll_port to reach echo-server via NCG"
if [[ -n "$poll_port" ]]; then
  sleep 0.3
  status=$(exec_curl test-netcheck "http://ncg-proxy:${poll_port}/echo-test")
  if [[ "$status" == "200" ]]; then
    ok "http://ncg-proxy:${poll_port}/echo-test → HTTP $status (full permit→proxy→inject flow works!)"
  else
    fail "http://ncg-proxy:${poll_port}/echo-test → HTTP $status (expected 200)"
  fi
else
  info "Skipping check 21 (no port from approval)"
fi

# ── teardown ──────────────────────────────────────────────────────────────────
if $TEARDOWN; then
  info "Tearing down test stack..."
  $COMPOSE down -v --remove-orphans 2>/dev/null
fi

# ── summary ───────────────────────────────────────────────────────────────────
echo ""
echo "────────────────────────────────────────"
if [[ $FAIL -eq 0 ]]; then
  echo -e "${GREEN}All $PASS checks passed${NC}"
  exit 0
else
  echo -e "${RED}$FAIL check(s) failed, $PASS passed${NC}"
  exit 1
fi
