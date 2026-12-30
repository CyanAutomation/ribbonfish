#!/bin/sh
set -eu

nss_database="${HOME}/.pki/nssdb"
mkdir -p "$nss_database"
certutil -N --empty-password -d "sql:${nss_database}"
certutil -A -d "sql:${nss_database}" -n "Ribbonfish qualification CA" -t "C,," \
  -i /usr/local/share/ca-certificates/ribbonfish-qualification-ca.crt
exec node src/main.ts
