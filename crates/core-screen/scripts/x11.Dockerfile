# Xvfb and the small X clients the X11 tests drive and read back.
FROM alpine:3.20
RUN apk add --no-cache xvfb xev xclip xrandr xsetroot xeyes coreutils curl font-misc-misc
