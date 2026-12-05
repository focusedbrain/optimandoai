# mail-edge: every DNS query goes to the validating resolver in the
# container (unbound on 127.0.0.1), never to a public resolver.
dns {
  nameserver = ["127.0.0.1:53"];
  timeout = 2s;
  retransmits = 3;
}
# Upper bound for one scan; the capture proxy waits RSPAMD_TIMEOUT.
task_timeout = 30s;
# No scan history: rspamd's roll history keeps the envelope sender of
# each scan and writes it to $DBDIR/rspamd.history at shutdown. 0 rows:
# nothing is kept, no file is written (checked with rspamd 4.3). The
# controller's /history then answers with an error; nothing here uses it.
history_rows = 0;
