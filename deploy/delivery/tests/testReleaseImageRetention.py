from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from releaseImageRetention import retirementTarget


class ReleaseImageRetentionTest(unittest.TestCase):
    def test_superseded_image_requires_a_matching_completed_cutover(self):
        name = 'app-before-122-1'
        image = 'sha256:old'
        old = {'Name': '/' + name, 'Image': image, 'State': {'Status': 'exited'},
               'HostConfig': {'ReadonlyRootfs': True}, 'Config': {'Image': 'old'}}
        transactions = {
            name: {'predecessorId': image, 'predecessorImage': 'old'},
        }
        self.assertTrue(retirementTarget(old, transactions, {'new', 'latest'}, {'old'}))
        self.assertFalse(retirementTarget(old, transactions, {image}, {'old'}))
        self.assertFalse(retirementTarget(old, transactions, set(), set()))
        self.assertFalse(retirementTarget(old, {}, set(), {'old'}))
        old['State']['Status'] = 'running'
        self.assertFalse(retirementTarget(old, transactions, set(), {'old'}))
        old['State']['Status'] = 'exited'
        old['HostConfig']['ReadonlyRootfs'] = False
        self.assertFalse(retirementTarget(old, transactions, set(), {'old'}))

    def test_cold_image_key_is_scoped_and_distinct_from_capsule_keys(self):
        from stagingBackupArchive import archiveKey
        receipt = {'imageId': 'sha256:' + 'a' * 64, 'capsuleSha256': 'b' * 64}
        self.assertEqual(archiveKey(receipt, 'production'),
                         'aivideoReleaseBackups/hz/retention/images/' + 'a' * 64 + '/' + 'b' * 64 + '.zj')
        with self.assertRaisesRegex(RuntimeError, 'invalid archived image identity'):
            archiveKey({**receipt, 'imageId': '../other'})

    def test_failed_archive_readback_and_changed_container_both_keep_local_resources(self):
        from contextlib import nullcontext
        import tempfile
        from unittest.mock import Mock, patch
        from releaseImageRetention import archiveOne

        name = 'app-before-122-1'
        request = {'image': 'registry/image@sha256:' + 'a' * 64}
        old = {'Image': 'sha256:' + 'a' * 64, 'Id': 'original'}
        candidate = (name, old, request)

        def putArtifact(_command, path, _maximum):
            path.write_bytes(b'OCI fixture')

        for readbackFails in (True, False):
            with self.subTest(readbackFails=readbackFails), tempfile.TemporaryDirectory() as directory:
                archive = Mock()
                if readbackFails:
                    archive.verify.side_effect = RuntimeError('archive readback failed')
                replacement = (name, {**old, 'Id': 'replacement'}, request)
                with patch.multiple('releaseImageRetention', privateDirectory=lambda _: directory,
                                    exportCommand=lambda _: (), boundedArchive=putArtifact, verifyArchive=Mock(),
                                    candidates=Mock(side_effect=[iter([candidate]), iter([replacement])]),
                                    command=Mock()) as _:
                    from releaseImageRetention import command
                    retire = lambda: archiveOne({'stateDirectory': directory}, archive,
                                                lambda _: ('current', {}), lambda _: nullcontext(), Mock())
                    if readbackFails:
                        with self.assertRaisesRegex(RuntimeError, 'archive readback failed'):
                            retire()
                    else:
                        self.assertEqual(retire(), [])
                    command.assert_not_called()
