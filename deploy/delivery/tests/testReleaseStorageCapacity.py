from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from volumeSnapshot import backupCapacity, quantum, reserve


class ReleaseStorageCapacityTest(unittest.TestCase):
    def test_live_payload_is_used_for_peak_and_disk_deficit(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            volume = root / 'live.ext4'
            with volume.open('wb') as target:
                target.write(b'data')
                target.truncate(4 * quantum)
            config = {'volumeImage': str(volume), 'backupDirectory': folder,
                      'backupCapsuleBytes': 2 * reserve}
            expected = 322 * quantum + reserve
            with patch('volumeSnapshot.availableSpace', return_value=expected - 1):
                result = backupCapacity(config)
            self.assertEqual(result['requiredBytes'], expected)
            self.assertEqual(result['remainingBytes'], -1)
            self.assertEqual(result['estimatedPayloadBytes'], quantum)

    def test_capsule_ceiling_is_checked_against_live_filesystem(self):
        with tempfile.TemporaryDirectory() as folder:
            volume = Path(folder) / 'live.ext4'
            volume.write_bytes(b'data')
            config = {'volumeImage': str(volume), 'backupDirectory': folder,
                      'backupCapsuleBytes': 256 * quantum}
            with self.assertRaisesRegex(RuntimeError, 'configured backup capsule too small'):
                backupCapacity(config)


if __name__ == '__main__':
    unittest.main()
