# mail-edge: every DNS query goes to the validating resolver in the
# container (unbound on 127.0.0.1), never to a public resolver.
dns {
  nameserver = ["127.0.0.1:53"];
  timeout = 2s;
  retransmits = 3;
}
# Upper bound for one scan; the capture proxy waits RSPAMD_TIMEOUT.
task_timeout = 30s;
