# Local fuzzy storage: learns only from spam the operator confirms through
# the main server (gate purpose "learn"). Never shared, never queried by
# anything but this host.
bind_socket = "127.0.0.1:11335";
count = 1;
backend = "redis";
servers = "127.0.0.1:{{REDIS_PORT}}";
expire = {{FUZZY_EXPIRE}};
allow_update = ["127.0.0.1"];
