# mail-edge: notice level, and a task line without Message-ID, addresses,
# symbol options or anything else taken from the message content.
level = "notice";
systemd = true;
log_re_cache = false;
log_format = "qid: <$qid>,$if_ip{ ip: $,} action: $action, score: $scores, symbols: [$symbols], len: $len, time: $time_real, dns req: $dns_req$if_settings_id{, settings_id: $}";
type = "console";
