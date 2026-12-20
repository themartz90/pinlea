import os
import runpy
import stat
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch


backup_module = runpy.run_path(str(Path(__file__).with_name('portable-backup.py')))
validate = backup_module['validate_references']
open_maintenance_lock = backup_module['open_maintenance_lock']
require_complete_media_references = backup_module['require_complete_media_references']


class InventoryTests(unittest.TestCase):
    def setUp(self):
        storage = '9c147454-1dc4-4759-a225-5156b29b7757'
        self.preview = storage + '.thumb.webp'
        self.metadata = {
            'mediaReferences': [{'storageId': storage, 'kind': 'image', 'size': 7, 'sha256': 'a' * 64}],
            'importReferences': [{'id': 'example', 'size': 19, 'sha256': 'b' * 64}],
            'media': {storage + '.bin': {'size': 7, 'sha256': 'a' * 64},
                      self.preview: {'size': 3, 'sha256': 'c' * 64},
                      'example.import': {'size': 19, 'sha256': 'b' * 64}}
        }

    def test_complete_inventory(self):
        validate(self.metadata)

    def test_missing_or_changed_import(self):
        for item in [None, {'size': 19, 'sha256': 'c' * 64}, {'size': 15, 'sha256': 'b' * 64}]:
            with self.subTest(item=item):
                self.metadata['media']['example.import'] = item
                with self.assertRaisesRegex(RuntimeError, 'Retained import'):
                    validate(self.metadata)

    def test_missing_thumbnail(self):
        del self.metadata['media'][self.preview]
        with self.assertRaisesRegex(RuntimeError, 'thumbnail'):
            validate(self.metadata)
        validate(self.metadata, require_previews=False)
        self.metadata['mediaReferences'][0]['kind'] = 'audio'
        validate(self.metadata)


class MaintenanceLockAndReferenceTests(unittest.TestCase):
    def test_creates_private_lock_dir_and_file(self):
        with tempfile.TemporaryDirectory() as root:
            lock_dir = Path(root) / 'locks'
            with patch.dict(os.environ, {'OPENKEEP_LOCK_DIR': str(lock_dir)}):
                descriptor = open_maintenance_lock('project-id')
            try:
                dir_stat = os.stat(lock_dir)
                file_stat = os.fstat(descriptor)
                self.assertEqual(stat.S_IMODE(dir_stat.st_mode), 0o700)
                self.assertEqual(stat.S_IMODE(file_stat.st_mode), 0o600)
                self.assertEqual(file_stat.st_uid, os.getuid())
            finally:
                os.close(descriptor)

    def test_rejects_symlink_lock_dir(self):
        with tempfile.TemporaryDirectory() as root:
            target = Path(root) / 'real'
            target.mkdir(mode=0o700)
            symlink = Path(root) / 'link'
            symlink.symlink_to(target)
            with patch.dict(os.environ, {'OPENKEEP_LOCK_DIR': str(symlink)}):
                with self.assertRaises((OSError, RuntimeError)):
                    open_maintenance_lock('project-id')

    def test_rejects_group_or_world_accessible_lock_dir(self):
        with tempfile.TemporaryDirectory() as root:
            lock_dir = Path(root) / 'shared'
            lock_dir.mkdir(mode=0o755)
            os.chmod(lock_dir, 0o755)
            with patch.dict(os.environ, {'OPENKEEP_LOCK_DIR': str(lock_dir)}):
                with self.assertRaisesRegex(RuntimeError, 'lock directory'):
                    open_maintenance_lock('project-id')

    def test_rejects_insecure_existing_lock_file(self):
        with tempfile.TemporaryDirectory() as root:
            lock_dir = Path(root) / 'locks'
            lock_dir.mkdir(mode=0o700)
            os.chmod(lock_dir, 0o700)
            lock_file = lock_dir / 'openkeep-maintenance-project-id.lock'
            lock_file.write_text('')
            os.chmod(lock_file, 0o644)
            with patch.dict(os.environ, {'OPENKEEP_LOCK_DIR': str(lock_dir)}):
                with self.assertRaisesRegex(RuntimeError, 'lock file'):
                    open_maintenance_lock('project-id')

    def test_require_complete_media_references_checks_drawing_preview(self):
        class FakeCompose:
            args = ['docker', 'compose']
        services = {'db': {'Config': {'Env': []}}}
        captured = []

        def fake_output(args):
            captured.append(args[-1])
            return '0'

        with patch.dict(require_complete_media_references.__globals__, {'output': fake_output}):
            require_complete_media_references(FakeCompose(), services)
        self.assertEqual(len(captured), 1)
        self.assertIn("n.drawing->>'backgroundAttachmentId'", captured[0])
        self.assertIn("n.drawing->>'previewAttachmentId'", captured[0])
        self.assertIn('n.audio_attachment_id', captured[0])
        self.assertIn('n.attachment_ids', captured[0])


if __name__ == '__main__':
    unittest.main()
