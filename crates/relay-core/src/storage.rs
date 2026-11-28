use anyhow::{anyhow, Result};
use std::{fs::File, path::Path};

/// 在目标目录生成并同步临时文件，完整写入后才原子替换目标。
pub fn replace_file(path: &Path, write: impl FnOnce(&mut File) -> Result<()>) -> Result<()> {
    let parent = path.parent().ok_or_else(|| anyhow!("保存目录无效"))?;
    std::fs::create_dir_all(parent)?;
    let mut temp = tempfile::NamedTempFile::new_in(parent)?;
    write(temp.as_file_mut())?;
    temp.as_file().sync_all()?;
    temp.persist(path).map_err(|error| error.error)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    #[test]
    fn preserves_the_destination_if_writing_fails() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("状态.json");
        replace_file(&path, |file| Ok(file.write_all(b"original")?)).unwrap();
        assert!(replace_file(&path, |file| {
            file.write_all(b"partial")?;
            Err(anyhow!("写入失败"))
        }).is_err());
        assert_eq!(std::fs::read(&path).unwrap(), b"original");
        assert_eq!(std::fs::read_dir(directory.path()).unwrap().count(), 1);
    }
}
