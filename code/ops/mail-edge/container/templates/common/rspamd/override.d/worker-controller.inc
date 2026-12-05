# Loopback only. Without a configured password the controller grants access
# to clients in secure_ip (loopback) and to nobody else.
bind_socket = "127.0.0.1:{{RSPAMD_CONTROLLER_PORT}}";
count = 1;
secure_ip = ["127.0.0.1"];
allow_file_and_shm_inputs = false;
