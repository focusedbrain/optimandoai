# Unused on intake (the capture proxy calls the normal worker over HTTP);
# kept on loopback with client-named inputs refused.
bind_socket = "127.0.0.1:11332";
count = 1;
allow_file_and_shm_inputs = false;
