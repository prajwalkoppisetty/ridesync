import os
import shutil

def zip_downloaded_folder(folder_path="Downloaded_Songs", output_zip="Downloaded_Songs.zip"):
    """Compress the downloaded songs folder into a zip archive."""
    if not os.path.exists(folder_path):
        print(f"⚠️ Folder '{folder_path}' does not exist yet. Please run CODE.py first to download songs.")
        return

    archive_name = output_zip.replace('.zip', '')
    shutil.make_archive(archive_name, 'zip', folder_path)
    print(f"✅ Folder '{folder_path}' zipped successfully! Saved as '{output_zip}'")

if __name__ == "__main__":
    zip_downloaded_folder()
