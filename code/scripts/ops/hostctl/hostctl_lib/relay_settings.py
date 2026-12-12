"""What the relay role's checks and package step read: one flat view of the relay host.

The relay role is built in its own step. Until then its checks (relay_checks) and its package
step (relay_packages) are kept as they were and read this view, which the inventory (version 2)
produces with Inventory.relay_settings(). Neither is run by `hostctl apply` yet.
"""

from __future__ import annotations

from dataclasses import dataclass, field


@dataclass(frozen=True)
class DataVolume:
    file: str
    size_gib: int


@dataclass(frozen=True)
class RelaySettings:
    relay_host: str
    key_release_host: str
    db_port: int
    data_volume: DataVolume
    relay_commit: str
    code_dir: str
    relay_port: int
    etcd_client_port: int
    etcd_peer_port: int
    patroni_rest_port: int
    replicas: tuple = field(default_factory=tuple)
    backup_repository: object = None

    def local_ports(self) -> dict[str, int]:
        return {
            "PostgreSQL": self.db_port,
            "etcd client": self.etcd_client_port,
            "etcd peer": self.etcd_peer_port,
            "Patroni REST": self.patroni_rest_port,
            "relay": self.relay_port,
        }
