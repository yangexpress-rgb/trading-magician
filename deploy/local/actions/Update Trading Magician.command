#!/bin/bash
# Desktop action (ADR 0166): double-click in Finder. `tm setup` links it onto the
# Desktop; through the link it finds the install it belongs to.
SELF="$(cd "$(dirname "$(readlink "$0" || echo "$0")")" && pwd)"
"$SELF/../tm" update
status=$?
echo
read -r -p "Press Return to close this window. " _
exit $status
