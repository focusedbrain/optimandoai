"""Where hostctl keeps things on a host. One checkout per host, at one commit."""

CHECKOUT = "/opt/hostctl/checkout"          # the repository, at the commit the bootstrap line names
TOOL_SUBDIR = "code/scripts/ops/hostctl"    # this tool inside the checkout
BIN_LINK = "/usr/local/sbin/hostctl"        # what the units call
ETC = "/etc/hostctl"                        # host-local answers: alert mailbox and its password (root, 0600)
STATE_DIR = "/var/lib/hostctl"
STATE_FILE = f"{STATE_DIR}/state.json"
ALERT_STATE_FILE = f"{STATE_DIR}/alerts.json"
RUN_DIR = "/run/hostctl"
UNIT_DIR = "/etc/systemd/system"
