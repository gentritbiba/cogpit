#!/bin/sh
# Runs inside the container: the X11 tests against Xvfb, once as an X server
# normally runs and once without MIT-SHM and DAMAGE (the fallbacks), then the
# real cogpit-core against it for a screenshot to look at.
set -eu
export DISPLAY=:99

start_x() {
  rm -f /tmp/.X11-unix/X99 /tmp/.X99-lock
  # shellcheck disable=SC2086
  Xvfb :99 -screen 0 1280x800x24 -nolisten tcp -noreset $1 >/tmp/xvfb.log 2>&1 &
  XVFB=$!
  i=0
  until [ -S /tmp/.X11-unix/X99 ]; do
    i=$((i + 1)); [ "$i" -lt 100 ] || { cat /tmp/xvfb.log; exit 1; }
    sleep 0.1
  done
  # Two monitors side by side, as RandR 1.5 reports them. Giving `left` Xvfb's
  # one output retires the monitor RandR would otherwise report for it.
  xrandr --setmonitor left 640/169x800/211+0+0 screen
  xrandr --setmonitor right 640/169x800/211+640+0 none
  [ "$(xrandr --listmonitors | head -1)" = "Monitors: 2" ] || { xrandr --listmonitors; exit 1; }
}

stop_x() { kill "$XVFB"; wait "$XVFB" 2>/dev/null || true; }

for extensions in "" "-extension MIT-SHM -extension DAMAGE"; do
  echo "=== X11 tests, Xvfb ${extensions:-with every extension}"
  start_x "$extensions"
  timeout 300 /work/x11-tests --ignored --test-threads=1
  timeout 300 /work/library-tests --ignored --test-threads=1 backend::x11::
  stop_x
done

echo "=== cogpit-core against Xvfb"
start_x ""
xsetroot -solid '#2a4a6a'
xeyes -geometry 300x200+100+100 &
fifo=/tmp/core.stdin
mkfifo "$fifo"
/work/cogpit-core <"$fifo" >/tmp/core.out 2>/tmp/core.err &
exec 3>"$fifo"
echo '{"secret":"x11-proof-secret-0123456789","config":{"dataDir":"/tmp/data"}}' >&3
until grep -q port /tmp/core.out; do sleep 0.1; done
port=$(sed 's/.*"port":\([0-9]*\).*/\1/' /tmp/core.out)
h='x-cogpit-core-secret: x11-proof-secret-0123456789'
curl -sf -H "$h" "127.0.0.1:$port/v1/screen/status" | tee /out/x11-status.json
echo
curl -sf -H "$h" -H 'content-type: application/json' -X POST "127.0.0.1:$port/v1/screen/input" \
  -d '{"display":"left","events":[{"type":"move","x":0.6,"y":0.4}]}'
sleep 0.3
curl -sf -H "$h" "127.0.0.1:$port/v1/screen/screenshot?display=left&format=png" -o /out/x11-left.png -D /out/x11-left.headers
curl -sf -H "$h" "127.0.0.1:$port/v1/screen/screenshot?display=right" -o /out/x11-right.jpg
cat /out/x11-left.headers
exec 3>&-
stop_x
echo "=== done"
