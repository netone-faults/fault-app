#!/usr/bin/env python3
"""يشغّل Postgres محلي (من pgserver) ويطبع DATABASE_URL للتطوير والاختبار.
مش جزء من التطبيق نفسه: على السيرفر بتستخدم Neon أو أي Postgres.
"""
import os
import subprocess
import sys

try:
    import pgserver
except ImportError:
    sys.exit('محتاج: pip install pgserver')

BIN = os.path.join(os.path.dirname(pgserver.__file__), 'pginstall', 'bin')
DATA = os.environ.get('PGDATA_DIR', '/tmp/faultapp-pgdata')
DBS = ['faultapp', 'faultapp_test']
URL = 'postgresql://postgres@/{db}?host=' + DATA


def run(cmd, check=True):
    return subprocess.run(cmd, capture_output=True, text=True, check=check)


def main():
    if not os.path.exists(os.path.join(DATA, 'PG_VERSION')):
        os.makedirs(DATA, exist_ok=True)
        run([f'{BIN}/initdb', '-D', DATA, '-U', 'postgres', '--auth=trust'])
    run([f'{BIN}/pg_ctl', '-D', DATA, '-l', os.path.join(DATA, 'server.log'),
         '-o', f'-k {DATA}', 'start'], check=False)
    for db in DBS:
        subprocess.run([f'{BIN}/psql', URL.format(db='postgres'), '-c', f'create database {db}'],
                       capture_output=True, text=True)
    db = 'faultapp'
    if '--db' in sys.argv:
        db = sys.argv[sys.argv.index('--db') + 1]
    print(URL.format(db=db))


if __name__ == '__main__':
    main()
