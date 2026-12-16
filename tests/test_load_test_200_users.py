import importlib.util
import pathlib
import sys
import unittest


SCRIPT = pathlib.Path(__file__).parents[1] / "scripts" / "load-test-200-users.py"
SPEC = importlib.util.spec_from_file_location("ruview_load_test", SCRIPT)
LOAD_TEST = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = LOAD_TEST
SPEC.loader.exec_module(LOAD_TEST)


class LoadTestContractTests(unittest.TestCase):
    def test_nodes_are_distributed_across_non_overlapping_2g_channels(self):
        self.assertEqual([LOAD_TEST.channel_for_node(i) for i in range(6)], [1, 6, 11, 1, 6, 11])

    def test_frame_matches_server_csi_wire_header(self):
        packet = LOAD_TEST.build_csi_packet(7, 42, 6, 3, 0.5)
        self.assertEqual(len(packet), 20 + LOAD_TEST.CSI_SUBCARRIERS * 2)
        magic, node_id, antennas, subcarriers, frequency = LOAD_TEST.CSI_HEADER.unpack_from(packet)[:5]
        self.assertEqual(magic, LOAD_TEST.CSI_MAGIC)
        self.assertEqual(node_id, 7)
        self.assertEqual(antennas, 1)
        self.assertEqual(subcarriers, LOAD_TEST.CSI_SUBCARRIERS)
        self.assertEqual(frequency, 2437)

    def test_workday_has_200_people_and_repeatable_zone_snapshots(self):
        first = LOAD_TEST.Workday(seed=4).zone_counts()
        second = LOAD_TEST.Workday(seed=4).zone_counts()
        self.assertEqual(first, second)
        self.assertEqual(len(first), LOAD_TEST.WORKDAY_MINUTES + 1)
        self.assertTrue(all(sum(snapshot) == LOAD_TEST.PERSON_COUNT for snapshot in first))


if __name__ == "__main__":
    unittest.main()
