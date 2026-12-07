//! GRID series event feeds -> games ARGUS can analyse.
//!
//! The hackathon data is licensed: it is read from a local clone outside this repository, and everything
//! derived from it is written outside this repository, too (see `README.md`).

pub mod convert;
pub mod feed;
pub mod library;
pub mod roles;

pub use feed::{Game, read_series};

use std::fs::File;
use std::io::{BufReader, Read};
use std::path::Path;

/// Opens a feed, compressed (`.zst`) or not.
pub fn read_file(path: &Path) -> Result<Vec<Game>, String> {
    let name = path.display();
    let file = File::open(path).map_err(|e| format!("{name}: {e}"))?;
    let input: Box<dyn Read> = if path.extension().is_some_and(|x| x == "zst") {
        Box::new(ruzstd::decoding::StreamingDecoder::new(BufReader::new(file)).map_err(|e| format!("{name}: {e}"))?)
    } else {
        Box::new(file)
    };
    read_series(BufReader::with_capacity(1 << 20, input)).map_err(|e| format!("{name}: {e}"))
}

/// Reads many feeds on all cores, in the given order. Unreadable files are returned as errors.
pub fn read_files(files: &[std::path::PathBuf]) -> (Vec<Game>, Vec<String>) {
    use std::sync::Mutex;
    use std::sync::atomic::{AtomicUsize, Ordering};
    let next = AtomicUsize::new(0);
    type Read = (usize, Result<Vec<Game>, String>);
    let out: Mutex<Vec<Read>> = Mutex::new(Vec::new());
    std::thread::scope(|s| {
        for _ in 0..std::thread::available_parallelism().map(|n| n.get()).unwrap_or(4) {
            s.spawn(|| {
                while let Some((i, f)) = Some(next.fetch_add(1, Ordering::Relaxed)).and_then(|i| files.get(i).map(|f| (i, f))) {
                    let r = read_file(f);
                    out.lock().unwrap().push((i, r));
                }
            });
        }
    });
    let mut out = out.into_inner().unwrap();
    out.sort_by_key(|x| x.0);
    let (mut games, mut errors) = (Vec::new(), Vec::new());
    for (_, r) in out {
        match r {
            Ok(g) => games.extend(g),
            Err(e) => errors.push(e),
        }
    }
    (games, errors)
}
