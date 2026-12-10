#!/bin/sh
# Relays safe at boot (optional, recommended)
# ─────────────────────────────────────────────────────────────────
# After a power cut, the XL9535 relay boards come up with every pin an
# input pulled HIGH — on these active-high boards that's EVERY relay on:
# compressor, both heat stages, reversing valve, fan, and each damper's OPEN
# and CLOSE together. Node clears that once the server starts, but the Pi
# takes a minute or so to boot that far. This runs a few seconds into boot
# and clears it straight away.
#
# It only touches a board still in its power-on state (config register 0xFF).
# A board some earlier process already configured is left alone, so this is a
# no-op when only the Pi rebooted and the boards kept their power. Boards it
# did clear are listed in /run/smarthome-relays-reset (/run is emptied every
# boot) so the server knows those damper positions can't be trusted.
#
# Install (needs i2c-tools: sudo apt install i2c-tools):
#   sudo cp scripts/relays-safe-boot.sh /usr/local/sbin/ && sudo chmod 755 /usr/local/sbin/relays-safe-boot.sh
#   sudo tee /etc/systemd/system/relays-safe-boot.service >/dev/null <<'UNIT'
#   [Unit]
#   Description=Clear HVAC relay boards at power-on
#   DefaultDependencies=no
#   After=systemd-modules-load.service
#   Before=basic.target
#   [Service]
#   Type=oneshot
#   ExecStart=/usr/local/sbin/relays-safe-boot.sh
#   [Install]
#   WantedBy=sysinit.target
#   UNIT
#   sudo systemctl enable relays-safe-boot.service
#
# Board addresses: 0x20 dampers, 0x21 air handler, 0x22 boiler.

BUS=1
BOARDS="0x20 0x21 0x22"
MARKER=/run/smarthome-relays-reset

# /dev/i2c-1 can take a moment to appear this early.
i=0
while [ ! -e /dev/i2c-$BUS ] && [ $i -lt 50 ]; do sleep 0.1; i=$((i + 1)); done
[ -e /dev/i2c-$BUS ] || modprobe i2c-dev 2>/dev/null

cleared=""
for addr in $BOARDS; do
  config=$(i2cget -y $BUS "$addr" 0x06 2>/dev/null) || continue
  if [ "$config" = "0xff" ]; then
    i2cset -y $BUS "$addr" 0x02 0x00 && i2cset -y $BUS "$addr" 0x06 0x00 && cleared="$cleared $addr"
  fi
done

[ -n "$cleared" ] && echo "$(date +%s)$cleared" > "$MARKER"
exit 0
