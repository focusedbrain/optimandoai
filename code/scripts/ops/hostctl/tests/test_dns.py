import unittest

import dnsfake
from hostctl_lib import dns


class Wire(dns.Host):
    """Answers every query with reply(query) for one fixed reply function."""

    def __init__(self, answer):
        super().__init__(out=lambda line: None)
        self.answer = answer
        self.seen = []

    def dns_exchange(self, server, query, tcp, timeout):
        self.seen.append((server, tcp))
        return self.answer(query, tcp)


class ParseTest(unittest.TestCase):
    def test_query_is_a_recursive_standard_query(self):
        q = dns.query(0x1234, "pack1.b3ap.com", dns.A)
        self.assertEqual(q[:12], bytes.fromhex("123401000001000000000000"))
        self.assertEqual(dnsfake.read_query(q), (0x1234, "pack1.b3ap.com", 1))

    def test_a_and_aaaa_records_are_read(self):
        q = dns.query(7, "pack1.b3ap.com", dns.AAAA)
        r = dnsfake.reply(q, [("pack1.b3ap.com", "AAAA", "2a04:e8c0:18:83e6::1")])
        self.assertEqual(dns.parse(r, 7, "pack1.b3ap.com", dns.AAAA), (0, {"2a04:e8c0:18:83e6::1"}, False))

    def test_a_cname_chain_is_followed_and_other_owners_are_ignored(self):
        q = dns.query(7, "pack1.b3ap.com", dns.A)
        r = dnsfake.reply(q, [("pack1.b3ap.com", "CNAME", "edge.example.net"),
                              ("edge.example.net", "A", "37.114.32.74"),
                              ("unrelated.example.org", "A", "198.51.100.1")])
        self.assertEqual(dns.parse(r, 7, "pack1.b3ap.com", dns.A)[1], {"37.114.32.74"})

    def test_a_reply_to_another_query_is_refused(self):
        q = dns.query(7, "pack1.b3ap.com", dns.A)
        with self.assertRaises(dns.NoAnswer):
            dns.parse(dnsfake.reply(q, qid=8), 7, "pack1.b3ap.com", dns.A)
        other = dns.query(7, "in1.b3ap.com", dns.A)
        with self.assertRaises(dns.NoAnswer):
            dns.parse(dnsfake.reply(other), 7, "pack1.b3ap.com", dns.A)
        with self.assertRaises(dns.NoAnswer):
            dns.parse(dnsfake.reply(q)[:20], 7, "pack1.b3ap.com", dns.A)

    def test_a_compression_loop_is_refused(self):
        q = dns.query(7, "pack1.b3ap.com", dns.A)
        r = bytearray(dnsfake.reply(q, [("pack1.b3ap.com", "A", "37.114.32.74")]))
        r[12:14] = b"\xc0\x0c"  # the question name points at itself
        with self.assertRaises(dns.NoAnswer):
            dns.parse(bytes(r), 7, "pack1.b3ap.com", dns.A)


class AskTest(unittest.TestCase):
    def test_a_truncated_udp_answer_is_asked_again_over_tcp(self):
        h = Wire(lambda q, tcp: dnsfake.reply(q, [("pack1.b3ap.com", "A", "37.114.32.74")]) if tcp
                 else dnsfake.reply(q, truncated=True))
        self.assertEqual(dns.ask(h, "9.9.9.9", "pack1.b3ap.com", dns.A), (0, {"37.114.32.74"}))
        self.assertEqual(h.seen, [("9.9.9.9", False), ("9.9.9.9", True)])

    def test_servfail_is_no_answer_and_nxdomain_is_one(self):
        with self.assertRaisesRegex(dns.NoAnswer, "SERVFAIL"):
            dns.ask(Wire(lambda q, tcp: dnsfake.reply(q, rcode=2)), "9.9.9.9", "pack1.b3ap.com", dns.A)
        look = dns.public_lookup(Wire(lambda q, tcp: dnsfake.reply(q, rcode=3)), "pack1.b3ap.com")
        self.assertTrue(look.answer.nxdomain)
        self.assertEqual(look.answer.server, "9.9.9.9")

    def test_the_resolvers_are_public_and_asked_in_order(self):
        import ipaddress
        self.assertTrue(all(ipaddress.ip_address(s).is_global for s in dns.PUBLIC_RESOLVERS))
        h = Wire(lambda q, tcp: (_ for _ in ()).throw(TimeoutError()))
        look = dns.public_lookup(h, "pack1.b3ap.com")
        self.assertIsNone(look.answer)
        self.assertEqual([s for s, _ in h.seen], list(dns.PUBLIC_RESOLVERS))
        self.assertEqual(look.tried, [f"{s}: timed out" for s in dns.PUBLIC_RESOLVERS])


if __name__ == "__main__":
    unittest.main()
