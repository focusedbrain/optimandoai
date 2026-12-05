# Milter for Postfix on the sender: forwards each message to the local
# normal worker with settings "dkim_only" and adds the DKIM-Signature.
bind_socket = "127.0.0.1:{{RSPAMD_MILTER_PORT}}";
count = 1;
milter = yes;
timeout = 60s;
upstream "local" {
  default = yes;
  hosts = "127.0.0.1:{{RSPAMD_SCAN_PORT}}";
  settings_id = "dkim_only";
}
discard_on_reject = false;
quarantine_on_reject = false;
allow_file_and_shm_inputs = false;
