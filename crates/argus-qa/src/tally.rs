//! Pass/fail bookkeeping shared by QC and QA.

use serde::Serialize;
use std::cell::RefCell;

#[derive(Serialize, Clone, Debug, Default)]
pub struct Tally {
    pub name: String,
    pub runs: u64,
    pub fails: u64,
    pub examples: Vec<String>,
    /// Share that has to hold. 1 for rules; less for readings of positions, which cannot always be right.
    pub target: f64,
}

impl Tally {
    /// Measured for the record only.
    pub fn info(&self) -> bool {
        self.name.contains("informational")
    }
    pub fn ok(&self) -> bool {
        self.fails == 0 || self.rate() >= self.target
    }
    pub fn rate(&self) -> f64 {
        if self.runs == 0 { 1.0 } else { 1.0 - self.fails as f64 / self.runs as f64 }
    }
}

#[derive(Serialize, Default, Debug)]
pub struct Book {
    pub tallies: Vec<Tally>,
}

impl Book {
    pub fn check(&mut self, name: &str, ok: bool, detail: impl FnOnce() -> String) {
        self.gate(name, 1.0, ok, detail);
    }

    /// A check that has to hold in the share `target` of all cases.
    pub fn gate(&mut self, name: &str, target: f64, ok: bool, detail: impl FnOnce() -> String) {
        let t = match self.tallies.iter().position(|t| t.name == name) {
            Some(i) => &mut self.tallies[i],
            None => {
                self.tallies.push(Tally { name: name.to_string(), target, ..Default::default() });
                self.tallies.last_mut().unwrap()
            }
        };
        t.runs += 1;
        if !ok {
            t.fails += 1;
            if t.examples.len() < 8 {
                t.examples.push(detail());
            }
        }
    }

    /// Checks that missed their target (informational ones never do).
    pub fn failures(&self) -> u64 {
        self.tallies.iter().filter(|t| !t.info() && !t.ok()).count() as u64
    }

    pub fn print(&self, title: &str) {
        println!("\n== {title} ==");
        for t in &self.tallies {
            let mark = if t.info() || title.contains("informational") { "INFO" } else if t.ok() { "PASS" } else { "FAIL" };
            let target = if t.target < 1.0 { format!("  (target {:.1}%)", t.target * 100.0) } else { String::new() };
            println!("{mark} {:>7}/{:<7} {:>8.3}%  {}{target}", t.runs - t.fails, t.runs, t.rate() * 100.0, t.name);
            for e in t.examples.iter().take(3) {
                println!("        e.g. {e}");
            }
        }
    }
}

thread_local! {
    static LAST_PANIC: RefCell<String> = const { RefCell::new(String::new()) };
}

/// Installs a quiet panic hook that remembers the message (so fuzzing does not flood stderr).
pub fn quiet_panics() {
    std::panic::set_hook(Box::new(|info| {
        let loc = info.location().map(|l| format!(" at {}:{}", l.file(), l.line())).unwrap_or_default();
        let msg = info
            .payload()
            .downcast_ref::<&str>()
            .map(|s| s.to_string())
            .or_else(|| info.payload().downcast_ref::<String>().cloned())
            .unwrap_or_default();
        LAST_PANIC.with(|p| *p.borrow_mut() = format!("{msg}{loc}"));
    }));
}

/// Runs `f`, turning a panic into `Err(message)`.
pub fn guarded<T>(f: impl FnOnce() -> T) -> Result<T, String> {
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(f)).map_err(|_| LAST_PANIC.with(|p| p.borrow().clone()))
}
