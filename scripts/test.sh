#!/usr/bin/env bash
# يشغّل الاختبارات على قاعدة بيانات حقيقية.
# لو عندك Postgres جاهز: TEST_DATABASE_URL=postgres://... npm test
set -euo pipefail
cd "$(dirname "$0")/.."

if [ -n "${TEST_DATABASE_URL:-}" ]; then
  export DATABASE_URL="$TEST_DATABASE_URL"
else
  echo "[test] بشغّل Postgres محلي مؤقت…"
  export DATABASE_URL=$(python3 scripts/dev-db.py --db faultapp_test | tail -1)
fi

export NODE_ENV=test
export ADMIN_USERNAME=admin
export ADMIN_PASSWORD=test-admin-pass
node --test --test-concurrency=1 test/*.test.js
