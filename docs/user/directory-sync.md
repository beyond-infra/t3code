# Sync a directory to your computer

The desktop app can pull a project or folder from an environment onto the computer running the app. The desktop app and the environment's T3 server must both include directory sync; this feature is available in the `feature/directory-sync` branch of this fork.

1. Connect the desktop app to the environment and open a project.
2. In the files panel, choose **Sync project to this computer** to sync the project root. To sync a subfolder, open its context menu and choose **Sync to this computer**.
3. Choose a local destination folder. The selected remote directory's contents are placed directly in that folder.
4. To update the copy, run the same action again and choose the same destination folder.

Each run is a one-way snapshot, not continuous synchronization. Files are compared by content; unchanged files are not downloaded. Changed files are transferred whole and replace the corresponding local files after their contents are verified. Empty directories and symbolic links are included; regular file permissions and modification times are restored. Local-only files are retained, so remote deletions are not mirrored. If a local file conflicts with a remote symbolic link, or a local symbolic link or directory conflicts with a remote file, the operation stops rather than replacing it.

The connection needs the `filesystem:read` scope. The control is available in the desktop app; browser and mobile clients do not have access to a local destination picker. A server without the matching directory-sync RPC cannot serve this feature.
