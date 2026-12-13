# Compare and transfer files between a T3 environment and your computer

In the desktop app, open **Files** for a project and select **Sync project files**. Choose a local folder to compare with the server folder. The desktop app remembers your choice for that project and compares it automatically the next time. Use **Change folder** to pick a different one.

To work with a subfolder, right-click it and select **File sync…**. A subfolder remembers its own pairing separately from the project root.

Files with the same relative path appear in the same row. Labels next to file names identify newer, older, and one-sided files. **Differences only** is on by default and hides files whose contents match.

- Select files on the server side and click **Download** to copy them to the local folder.
- Select files on the computer side and click **Upload** to copy them to the server folder.

Use **Select all** on either side to select transferable items in the current filter, including items in collapsed folders. It skips paths already selected on the other side. Changing the filter keeps your selection, and the transfer count includes any hidden selections.

Transfers replace files with the same name at the destination. To copy an older version over a newer one, select the older file. Selecting a folder includes its regular files, nested folders, and empty folders. Clear individual selections to leave them out. Source deletions do not remove destination files, and symbolic links are shown without transfer controls. Uploads are limited to 50 MB per file.

The environment needs filesystem read permission to compare and download, and filesystem write permission to upload. Both the desktop app and server need the file sync feature from this fork.
