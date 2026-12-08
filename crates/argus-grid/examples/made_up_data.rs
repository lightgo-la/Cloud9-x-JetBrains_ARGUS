//! Writes a folder that looks like the hackathon repository, with simulated games: for the tests of the import, which may not need licensed data.
//!   cargo run -p argus-grid --example made_up_data -- <DIR> [SERIES]

use std::fs;
use std::path::PathBuf;

#[path = "../tests/writer/mod.rs"]
mod writer;

fn main() -> std::io::Result<()> {
    let mut args = std::env::args().skip(1);
    let dir = PathBuf::from(args.next().expect("usage: made_up_data <DIR> [SERIES]"));
    let n: usize = args.next().map_or(6, |v| v.parse().expect("SERIES is a number"));
    for d in ["lol/feeds", "meta"] {
        fs::create_dir_all(dir.join(d))?;
    }
    let (_, feed) = writer::series();
    let (mut series, mut games) = (String::from("series_id,event,stage,scheduled_start,teams,file\n"), String::from("title,game_id,finished,session_valid\n"));
    for i in 0..n {
        let id = 77 + i;
        // Every series has its own number and its own games.
        let own = feed.replace("\"77\"", &format!("\"{id}\"")).replace("game-1", &format!("match-{i}-a")).replace("game-2", &format!("match-{i}-b"));
        fs::write(dir.join(format!("lol/feeds/{id}.jsonl")), own)?;
        series += &format!("{id},\"Cup, Spring\",Final,2026-03-{:02}T12:00:00Z,A vs B,lol/feeds/{id}.jsonl\n", i + 1);
        games += &format!("lol,match-{i}-a,True,True\nlol,match-{i}-b,True,True\n");
    }
    fs::write(dir.join("lol/series.csv"), series)?;
    fs::write(dir.join("meta/games.csv"), games)?;
    fs::write(dir.join("meta/teams.csv"), "title,team_id,name\nlol,team-0,Made-up Blues\nlol,team-1,Made-up Reds\n")
}
