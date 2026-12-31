import unittest
import host


class Counters(unittest.TestCase):
    def test_guest_not_counted_twice_or_wait_reclaimed(self):
        before = host.ticks('cpu 40 0 60 500 25 25 0 0 10 0')
        after = host.ticks('cpu 80 0 80 525 35 25 0 5 20 0')
        self.assertEqual(host.idle(before, after), .25)
        with self.assertRaises(ValueError):
            host.idle(after, before)

    def test_memory_available_not_cache_or_free(self):
        self.assertEqual(host.memory('MemTotal: 100 kB\nMemFree: 1 kB\nMemAvailable: 25 kB\n'),
                         (25600, 102400))


if __name__ == '__main__':
    unittest.main()
