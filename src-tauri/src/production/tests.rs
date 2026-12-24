use super::merges::*;
use super::*;
use crate::db::Db;
use parking_lot::Mutex;
use rusqlite::params;
use serde_json::{json, Value};
use std::path::Path;

const P: &str = "/tmp/octo-production";

fn at(s: &str) -> i64 {
    epoch_ms(s).expect(s)
}

fn test_db() -> Db {
    let tmp = tempfile::NamedTempFile::new().unwrap();
    let db = Db::open(tmp.path()).unwrap();
    db.insert_project("p1", "sample-project", P).unwrap();
    db
}

/// A build mission `id` on workspace and branch `id`, started at `created`.
fn mission(db: &Db, project: &str, id: &str, created: &str) {
    db.insert_workspace(id, project, id, "", id, Some(&format!("/tmp/wt/{id}")), "", None).unwrap();
    db.insert_mission(id, Some(id), project, "build", id, "active", None, "worktree", "none", "{}").unwrap();
    db.conn_ref().execute("UPDATE missions SET created_at = ?2 WHERE id = ?1", params![id, created]).unwrap();
}

fn archive(db: &Db, id: &str, when: &str) {
    db.archive_workspace(id).unwrap();
    db.conn_ref().execute("UPDATE missions SET archived_at = ?2 WHERE id = ?1", params![id, when]).unwrap();
}

fn pr(branch: &str, merged_at: &str) -> Value {
    json!({ "headRefName": branch, "mergedAt": merged_at, "isCrossRepository": false, "headRepositoryOwner": { "login": "sample-org" } })
}

/// A read at `read_at` that held every merge there was.
fn read(db: &Db, project: &str, prs: &[Value], read_at: &str) {
    db.record_merges(project, &parse(prs, &[]), Some(Span { from: 0, to: at(read_at) })).unwrap();
}

/// A settled run of `crew` in mission `id`: its id and its one stage's.
fn run(db: &Db, id: &str, crew: &str) -> (String, String) {
    db.conn_ref()
        .execute_batch(&format!(
            "INSERT OR IGNORE INTO pipelines (id, name, created_at) VALUES ('{crew}', 'Crew {crew}', '');
             INSERT OR IGNORE INTO pipeline_stages (id, pipeline_id, position, role, agent_model, substrate)
             VALUES ('stage-{crew}', '{crew}', 0, 'plan', 'm', 'api');"
        ))
        .unwrap();
    let run = db.create_run(id, crew, "task", None, None, &[]).unwrap();
    db.conn_ref().execute("UPDATE runs SET status = 'completed' WHERE id = ?1", params![run]).unwrap();
    let stage = db.list_run_stages(&run).unwrap().pop().unwrap().id;
    (run, stage)
}

fn spend(db: &Db, mission: &str, surface: &str, source: &str, usd: f64, basis: &str) {
    db.conn_ref()
        .execute(
            "INSERT INTO spend_events (ts_utc, surface, project_id, workspace_id, mission_id, source_id, model_raw, model, input_tokens, cost_usd, cost_basis)
             VALUES ('2026-05-01T00:00:00+00:00', ?2, 'p1', ?1, ?1, ?3, 'm', 'm', 10, ?4, ?5)",
            params![mission, surface, source, usd, basis],
        )
        .unwrap();
}

const FROM: &str = "2026-06-01T00:00:00.000Z";
const TO: &str = "2026-07-01T00:00:00.000Z";
const BEFORE: &str = "2026-05-02T00:00:00.000Z";

fn question<'a>(crew: Option<&'a str>, unread: &'a [String]) -> Question<'a> {
    Question { from: at(FROM), to: at(TO), previous_from: Some(at(BEFORE)), crew, unread }
}

fn june(db: &Db, crew: Option<&str>) -> ProductionMetrics {
    db.production_rows(Some("p1"), crew, at(BEFORE)).unwrap().metrics(question(crew, &[]), &|_| true)
}

/// The period before, of `june`.
fn may(db: &Db) -> ProductionFigures {
    june(db, None).compared.unwrap().before
}

/// The time from `from` up to now.
fn onward(db: &Mutex<Db>, from: i64) -> ProductionFigures {
    let q = Question { from, to: chrono::Utc::now().timestamp_millis(), previous_from: None, crew: None, unread: &[] };
    db.lock().production_rows(None, None, from).unwrap().metrics(q, &|_| true).current
}

fn ever(db: &Mutex<Db>) -> ProductionFigures {
    onward(db, 0)
}

fn ids(named: &[Named]) -> Vec<&str> {
    named.iter().map(|n| n.id.as_str()).collect()
}

#[test]
fn an_empty_logbook_has_no_figures() {
    let m = june(&test_db(), None);
    let nothing = ProductionFigures::default();
    assert_eq!(m.compared, Some(Compared { now: nothing.clone(), before: nothing.clone() }));
    assert_eq!((m.crews.len(), m.to_read.len(), m.current), (0, 0, nothing));
    let all_time = Question { previous_from: None, ..question(None, &[]) };
    assert_eq!(test_db().production_rows(None, None, 0).unwrap().metrics(all_time, &|_| true).compared, None);
}

#[test]
fn the_backend_refuses_the_metrics_without_pro() {
    use crate::entitlement::Entitlement;
    let db = Mutex::new(test_db());
    let ask = |plan| crate::commands::production_metrics_in(&Entitlement::for_plan(plan), &db, None, question(None, &[]));
    match ask(None) {
        Err(crate::error::AppError::UpgradeRequired { feature, .. }) => assert_eq!(feature, "logbook.reports"),
        other => panic!("not refused: {other:?}"),
    }
    assert!(ask(Some("pro")).is_ok());
    // The command asks for the real plan, and the read behind it is gated too.
    let commands = include_str!("../commands.rs");
    assert!(commands.contains("production_metrics_in(&entitlement, &state.db"));
    let read = &commands[commands.find("pub async fn read_merges(").unwrap()..];
    assert!(read[..200].contains("require_logbook_reports()?;"));
}

#[test]
fn a_database_from_before_the_columns_loads_and_its_missions_read_as_unchecked() {
    let tmp = tempfile::NamedTempFile::new().unwrap();
    {
        let db = Db::open(tmp.path()).unwrap();
        db.insert_project("p1", "sample-project", P).unwrap();
        mission(&db, "p1", "old", "2026-06-02T00:00:00+00:00");
        archive(&db, "old", "2026-06-03T00:00:00+00:00");
        db.conn_ref()
            .execute_batch(
                "ALTER TABLE missions DROP COLUMN pr_merged_at;
                 ALTER TABLE projects DROP COLUMN merges_from; ALTER TABLE projects DROP COLUMN merges_to;",
            )
            .unwrap();
    }
    let db = Db::open(tmp.path()).unwrap();
    assert_eq!(db.get_mission("old").unwrap().unwrap().title, "old", "the old row loads");
    let f = june(&db, None).current;
    assert_eq!((f.missions, f.opened, f.shipped, f.unmerged, f.unchecked), (1, 1, 0, 0, 1), "not known, never unmerged");
    // The first read dates it: the app was closed when it merged.
    read(&db, "p1", &[pr("old", "2026-06-02T12:00:00Z")], "2026-06-20T00:00:00Z");
    let f = june(&db, None).current;
    assert_eq!((f.shipped, f.unchecked, f.lead_median_secs), (1, 0, Some(12 * 3600)));
}

#[test]
fn throughput_counts_opened_shipped_and_archived_unmerged() {
    let db = test_db();
    mission(&db, "p1", "shipped", "2026-05-20T00:00:00+00:00"); // opened the period before
    mission(&db, "p1", "open", "2026-06-05T00:00:00+00:00");
    mission(&db, "p1", "dropped", "2026-06-06T00:00:00+00:00");
    archive(&db, "dropped", "2026-06-08T00:00:00+00:00");
    read(&db, "p1", &[pr("shipped", "2026-06-03T00:00:00Z")], "2026-06-09T00:00:00Z");
    let m = june(&db, None);
    let f = &m.current;
    assert_eq!((f.missions, f.opened, f.shipped, f.unmerged, f.unchecked, f.without_merge), (3, 2, 1, 1, 0, 2));
    assert_eq!(may(&db).opened, 1, "the shipped one was opened the period before");
}

/// Case A of the review: six missions merged on 10 June, last read on 3 June.
#[test]
fn case_a_merges_since_the_last_read_make_the_project_due_a_read() {
    let db = test_db();
    let six = ["a1", "a2", "a3", "a4", "a5", "a6"];
    for id in six {
        mission(&db, "p1", id, "2026-06-02T00:00:00+00:00");
    }
    read(&db, "p1", &[], "2026-06-03T00:00:00Z");
    let m = june(&db, None);
    assert_eq!(ids(&m.to_read), ["p1"]);
    assert_eq!((m.current.shipped, m.current.without_merge), (0, 6), "all six are provisional");
    read(&db, "p1", &six.map(|b| pr(b, "2026-06-10T00:00:00Z")), "2026-06-11T00:00:00Z");
    let m = june(&db, None);
    assert_eq!((m.current.shipped, m.current.without_merge), (6, 0));
    assert_eq!(ids(&m.to_read), [] as [&str; 0], "every one has its merge: nothing left to ask");
}

/// Case B: archived while its pull request is in review, merged the next day.
#[test]
fn case_b_an_archived_mission_that_merges_later_leaves_the_unmerged_spend() {
    let db = test_db();
    mission(&db, "p1", "b", "2026-06-02T00:00:00+00:00");
    spend(&db, "b", "talk", "b", 9.0, "computed");
    read(&db, "p1", &[], "2026-06-03T00:00:00Z");
    archive(&db, "b", "2026-06-04T00:00:00+00:00");
    let f = june(&db, None).current;
    assert_eq!((f.unmerged, f.unchecked), (0, 1), "no read since it was archived");
    read(&db, "p1", &[], "2026-06-04T12:00:00Z");
    let m = june(&db, None);
    assert_eq!((m.current.unmerged, m.current.unmerged_usd), (1, 9.0));
    assert_eq!((ids(&m.to_read), m.current.without_merge), (vec!["p1"], 1), "and still due a read");
    read(&db, "p1", &[pr("b", "2026-06-05T00:00:00Z")], "2026-06-06T00:00:00Z");
    let f = june(&db, None).current;
    assert_eq!((f.shipped, f.shipped_usd, f.unmerged, f.unmerged_usd), (1, 9.0, 0, 0.0));
}

#[test]
fn a_mission_of_the_period_before_alone_makes_the_project_due_a_read() {
    let db = test_db();
    mission(&db, "p1", "may", "2026-05-10T00:00:00+00:00");
    archive(&db, "may", "2026-05-12T00:00:00+00:00");
    let m = june(&db, None);
    assert_eq!((m.current.missions, may(&db).unchecked), (0, 1));
    assert_eq!(ids(&m.to_read), ["p1"]);
}

/// Opened before both periods and still open, it may have merged in either.
#[test]
fn an_older_mission_still_open_is_read_for_and_counted_once_it_merges() {
    let db = test_db();
    mission(&db, "p1", "april", "2026-04-10T00:00:00+00:00");
    mission(&db, "p1", "april-archived", "2026-04-10T00:00:00+00:00");
    archive(&db, "april-archived", "2026-04-12T00:00:00+00:00");
    assert_eq!(db.merges_needed_from("p1", at(BEFORE)).unwrap(), Some(at(BEFORE)), "no earlier than the periods");
    let older = |db: &Db| (june(db, None).current.older_unchecked, may(db).older_unchecked);
    assert_eq!((ids(&june(&db, None).to_read), older(&db)), (vec!["p1"], (1, 1)));
    assert_eq!(june(&db, None).current.missions, 0, "it isn't one of the period's");
    // Read since June: May is still unknown.
    let june_only = Span { from: at(FROM), to: at("2026-06-20T00:00:00Z") };
    db.record_merges("p1", &[], Some(june_only)).unwrap();
    assert_eq!(older(&db), (0, 1));
    read(&db, "p1", &[pr("april", "2026-06-10T00:00:00Z")], "2026-06-21T00:00:00Z");
    assert_eq!((june(&db, None).current.shipped, older(&db), june(&db, None).to_read), (1, (0, 0), vec![]));
}

#[test]
fn a_mission_ships_once_at_its_first_merge_and_stays_shipped_when_reopened() {
    let db = test_db();
    mission(&db, "p1", "a", "2026-06-02T00:00:00+00:00");
    // Two pull requests from its branch, the latest first, as `gh` lists them.
    // Seen by a read that wasn't whole, it may have merged before that one.
    db.record_merges("p1", &parse(&[pr("a", "2026-06-20T00:00:00Z")], &[]), None).unwrap();
    assert_eq!((june(&db, None).current.shipped, ids(&june(&db, None).to_read)), (1, vec!["p1"]));
    read(&db, "p1", &[pr("a", "2026-06-20T00:00:00Z"), pr("a", "2026-06-04T00:00:00Z")], "2026-06-21T00:00:00Z");
    archive(&db, "a", "2026-06-21T00:00:00+00:00");
    db.restore_workspace("a").unwrap();
    archive(&db, "a", "2026-06-25T00:00:00+00:00");
    read(&db, "p1", &[pr("a", "2026-06-24T00:00:00Z")], "2026-06-26T00:00:00Z");
    let f = june(&db, None).current;
    assert_eq!((f.missions, f.shipped, f.unmerged), (1, 1, 0));
    assert_eq!(f.lead_median_secs, Some(2 * 86_400), "the first merge, not the last");
    assert_eq!(ids(&june(&db, None).to_read), [""; 0], "nothing left to read");
    // An earlier one, from a month read later, takes its place.
    read(&db, "p1", &[pr("a", "2026-06-03T00:00:00Z")], "2026-06-26T00:00:00Z");
    assert_eq!(june(&db, None).current.lead_median_secs, Some(86_400));
}

#[test]
fn nine_in_ten_lead_times_are_at_most_the_p90() {
    let hour = 3_600_000;
    for n in 1..=23_i64 {
        let missions: Vec<MissionOutcome> =
            (1..=n).map(|h| MissionOutcome { project: "p".into(), merged_at: Some(h * hour), ..Default::default() }).collect();
        let projects = HashMap::from([("p".to_string(), MissionProject::default())]);
        let rows = ProductionRows { missions, projects, ..Default::default() };
        let q = Question { from: 0, to: 100 * hour, previous_from: None, crew: None, unread: &[] };
        let p90 = rows.metrics(q, &|_| true).current.lead_p90_secs.unwrap() / 3600;
        assert!(p90 * 10 >= n * 9 && (p90 - 1) * 10 < n * 9, "{p90} h of {n} missions of 1 to {n} hours");
    }
}

#[test]
fn a_merge_belongs_to_the_mission_that_was_running() {
    let m = |id: &str, created: &str| BranchMission {
        id: id.into(),
        workspace_id: "w".into(),
        branch: "fix-typo".into(),
        created_at: at(created),
    };
    let missions = [m("first", "2026-06-01T00:00:00Z"), m("second", "2026-06-10T00:00:00Z")];
    let merged = |when: &str| first_merges(&missions, &parse(&[pr("fix-typo", when)], &[]));
    assert_eq!(merged("2026-05-01T00:00:00Z"), vec![], "before either started");
    assert_eq!(merged("2026-06-05T00:00:00Z"), vec![("first".into(), at("2026-06-05T00:00:00Z"))]);
    assert_eq!(merged("2026-06-15T00:00:00Z"), vec![("second".into(), at("2026-06-15T00:00:00Z"))]);
}

#[test]
fn a_fork_counts_when_its_owner_is_one_of_the_remotes() {
    let dir = tempfile::tempdir().unwrap();
    let repo = git2::Repository::init(dir.path()).unwrap();
    repo.remote("origin", "git@github.com:Sample-Person/thing.git").unwrap();
    repo.remote("upstream", "https://github.com/sample-org/thing").unwrap();
    let owners: Vec<String> = crate::git_ops::remotes(dir.path()).into_iter().map(|r| r.owner).collect();
    let from = |owner: Value| {
        let mut v = pr("patch-1", "2026-06-05T00:00:00Z");
        v["isCrossRepository"] = true.into();
        v["headRepositoryOwner"] = owner;
        parse(&[v], &owners).len()
    };
    assert_eq!(from(json!({ "login": "sample-person" })), 1, "your own fork, whatever the case");
    assert_eq!(from(json!({ "login": "stranger" })), 0, "somebody else's branch of the same name");
    assert_eq!(from(Value::Null), 0, "a deleted fork names nobody");
    assert_eq!(parse(&[pr("patch-1", "2026-06-05T00:00:00Z")], &[]).len(), 1, "the repository's own branches need no owner");
}

/// Two crews in each mission, some of it done in Talk: neither carries the
/// other's part.
#[test]
fn a_crew_costs_only_what_its_own_runs_spent() {
    let db = test_db();
    mission(&db, "p1", "shared", "2026-06-02T00:00:00+00:00");
    let (_, planned) = run(&db, "shared", "planner");
    let (built_run, built) = run(&db, "shared", "builder");
    db.create_run("shared", "planner", "a draft never started", None, None, &[]).unwrap();
    spend(&db, "shared", "direct", &planned, 1.0, "computed");
    spend(&db, "shared", "direct", &built, 7.0, "computed");
    spend(&db, "shared", "direct", &built_run, 0.5, "computed"); // history reconciled on the run
    spend(&db, "shared", "talk", "shared", 1.5, "computed");
    read(&db, "p1", &[pr("shared", "2026-06-03T00:00:00Z")], "2026-06-04T00:00:00Z");
    let usd = |crew: Option<&str>| {
        let f = june(&db, crew).current;
        (f.shipped, f.shipped_priced, f.shipped_usd)
    };
    assert_eq!((usd(None), usd(Some("planner")), usd(Some("builder"))), ((1, 1, 10.0), (1, 1, 1.0), (1, 1, 7.5)));
    let names: Vec<String> = june(&db, Some("planner")).crews.into_iter().map(|c| c.name).collect();
    assert_eq!(names, ["Crew builder", "Crew planner"], "both stay on offer");
    let gone = june(&db, Some("gone"));
    assert_eq!(gone.current.missions, 0);
    assert!(gone.crews.iter().any(|c| c.id == "gone" && c.name == "Deleted crew"), "so does the chosen one");
}

/// A Codex stage stopped before it reports usage writes no ledger row, only
/// the flag: with $0.02 of other spend the mission is not a $0.02 mission.
#[test]
fn a_stage_that_never_reported_its_usage_makes_the_cost_unknown() {
    let db = test_db();
    mission(&db, "p1", "silent", "2026-06-02T00:00:00+00:00");
    let (_, stopped) = run(&db, "silent", "codex");
    let (_, other) = run(&db, "silent", "claude");
    db.set_run_stage_usage_unreported(&stopped).unwrap();
    spend(&db, "silent", "direct", &other, 0.02, "computed");
    read(&db, "p1", &[pr("silent", "2026-06-03T00:00:00Z")], "2026-06-04T00:00:00Z");
    let priced = |crew: Option<&str>| {
        let f = june(&db, crew).current;
        (f.shipped, f.shipped_priced, f.shipped_usd)
    };
    assert_eq!(priced(None), (1, 0, 0.0));
    assert_eq!((priced(Some("codex")), priced(Some("claude"))), ((1, 0, 0.0), (1, 1, 0.02)), "only the crew it happened to");
}

#[test]
fn an_unknown_cost_is_left_out_and_an_early_end_is_marked() {
    let db = test_db();
    for id in ["priced", "part-unpriced", "plan-zero", "nothing", "dropped", "dropped-unpriced"] {
        mission(&db, "p1", id, "2026-06-02T00:00:00+00:00");
    }
    archive(&db, "dropped", "2026-06-03T00:00:00+00:00");
    archive(&db, "dropped-unpriced", "2026-06-03T00:00:00+00:00");
    // Work a Claude plan covers is booked at API rates, like any other row,
    // and counts whole, whenever it was spent.
    for (id, usd, basis) in [
        ("priced", 1.5, "computed"),
        ("priced", 2.0, "provider"),
        ("part-unpriced", 4.0, "computed"),
        ("part-unpriced", 0.0, "unpriced"),
        ("plan-zero", 0.0, "subscription"),
        ("dropped", 0.75, "computed"),
        ("dropped-unpriced", 0.0, "unpriced"),
    ] {
        spend(&db, id, "run", id, usd, basis);
    }
    db.conn_ref().execute("UPDATE spend_events SET ended_early = 1 WHERE cost_usd IN (2.0, 4.0)", []).unwrap();
    let shipped = ["priced", "part-unpriced", "plan-zero", "nothing"].map(|b| pr(b, "2026-06-03T00:00:00Z"));
    read(&db, "p1", &shipped, "2026-06-04T00:00:00Z");
    let f = june(&db, None).current;
    assert_eq!((f.shipped, f.shipped_priced, f.shipped_usd, f.shipped_estimated_calls), (4, 1, 3.5, 1));
    assert_eq!((f.unmerged, f.unmerged_priced, f.unmerged_usd, f.unmerged_estimated_calls), (2, 1, 0.75, 0));
}

#[test]
fn a_period_cuts_by_instant_whatever_the_offset() {
    let db = test_db();
    // 02:30 on 1 June in Karachi is still May by UTC; 19:30 on 31 May in
    // Bogotá is already June.
    mission(&db, "p1", "may", "2026-06-01T02:30:00+05:00");
    mission(&db, "p1", "june", "2026-05-31T19:30:00-05:00");
    mission(&db, "p1", "first-instant", "2026-06-01T00:00:00+00:00");
    mission(&db, "p1", "last-instant", "2026-07-01T00:00:00+00:00");
    mission(&db, "p1", "past-it", "2026-07-01T00:00:00.500+00:00");
    assert_eq!((june(&db, None).current.opened, may(&db).opened), (3, 1), "each instant is in exactly one period");
}

#[test]
fn only_missions_that_can_ship_are_counted() {
    // The query's intents are the ones `mission::delivers` names.
    for intent in crate::mission::INTENTS {
        assert_eq!(crate::db::DELIVERING_MISSIONS.contains(&format!("'{intent}'")), crate::mission::delivers(intent), "{intent}");
    }
    let db = test_db();
    let set = |id: &str, column: &str, value: &str| {
        db.conn_ref().execute(&format!("UPDATE missions SET {column} = ?2 WHERE id = ?1"), params![id, value]).unwrap();
    };
    for id in ["counted", "a-review", "read-only", "main"] {
        mission(&db, "p1", id, "2026-06-02T00:00:00+00:00");
    }
    set("a-review", "intent", "review");
    set("read-only", "git_isolation", "readonly");
    db.set_workspace_worktree_path("main", P).unwrap();
    assert_eq!(june(&db, None).current.missions, 1);
    // A deleted workspace takes its mission with it, and its runs.
    db.delete_workspace("counted").unwrap();
    assert_eq!(june(&db, None).current.missions, 0);
}

#[test]
fn a_project_no_read_can_settle_stands_apart() {
    let db = test_db();
    db.insert_project("p2", "elsewhere", "/tmp/octo-elsewhere").unwrap();
    db.insert_project("p3", "closed", "/tmp/octo-closed").unwrap();
    for (project, id) in [("p1", "here"), ("p2", "there"), ("p3", "was-shipped"), ("p3", "was-open"), ("p3", "was-archived")] {
        mission(&db, project, id, "2026-06-02T00:00:00+00:00");
    }
    archive(&db, "was-archived", "2026-06-03T00:00:00+00:00");
    // Read after all of it, then closed: its pull requests may merge since.
    read(&db, "p3", &[pr("was-shipped", "2026-06-03T00:00:00Z")], "2026-06-04T00:00:00Z");
    db.close_project("p3").unwrap();
    let all = || db.production_rows(None, None, at(BEFORE)).unwrap().metrics(question(None, &[]), &|path| path == P);
    let f = all().current;
    assert_eq!((f.missions, f.opened, f.shipped, f.unmerged, f.unchecked, f.out_of_reach), (2, 2, 1, 0, 1, 3));
    assert_eq!(ids(&all().to_read), ["p1"], "only an open project on GitHub is read");
    // Read once, a host this can't name (an enterprise GitHub) is in reach.
    read(&db, "p2", &[], "2026-06-04T00:00:00Z");
    assert_eq!(ids(&all().to_read), ["p2", "p1"], "by name");
}

#[test]
fn a_project_that_could_not_be_read_leaves_the_rest_to_compare() {
    let db = test_db();
    db.insert_project("p2", "unread", "/tmp/octo-unread").unwrap();
    for (project, id, created) in [
        ("p1", "june", "2026-06-02T00:00:00+00:00"),
        ("p1", "may", "2026-05-10T00:00:00+00:00"),
        ("p2", "june-too", "2026-06-02T00:00:00+00:00"),
        ("p2", "may-too", "2026-05-10T00:00:00+00:00"),
    ] {
        mission(&db, project, id, created);
    }
    read(&db, "p1", &[pr("june", "2026-06-03T00:00:00Z"), pr("may", "2026-05-11T00:00:00Z")], "2026-06-20T00:00:00Z");
    read(&db, "p2", &[pr("may-too", "2026-05-11T00:00:00Z")], "2026-05-20T00:00:00Z");
    let failed = ["p2".to_string()];
    let m = db.production_rows(None, None, at(BEFORE)).unwrap().metrics(question(None, &failed), &|_| true);
    assert_eq!((m.current.shipped, m.current.missions, m.current.unread, m.current.unchecked), (1, 1, 1, 0));
    // Its May merge is known and its June ones aren't: counting it would say
    // "fewer shipped".
    let c = m.compared.unwrap();
    assert_eq!((c.now.shipped, c.before.shipped), (1, 1));
    assert_eq!(ids(&m.to_read), ["p2"], "still due");
}

/// Answers `Ask` from `$answer`, one command at a time.
macro_rules! ask {
    ($answer:expr) => {
        &|command: String| {
            let out: Option<String> = $answer(command);
            Box::pin(async move { out.map(String::into_bytes) })
        }
    };
}

/// `days` before now, one now for them all: a mission and the period it
/// starts share their instant.
fn ago(days: i64) -> String {
    static NOW: std::sync::LazyLock<i64> = std::sync::LazyLock::new(|| chrono::Utc::now().timestamp_millis());
    rfc3339(*NOW - days * 86_400_000).unwrap()
}

/// `n` merges of other people's branches.
fn others(n: usize) -> Vec<Value> {
    (0..n).map(|i| pr(&format!("other-{i}"), &ago(1))).collect()
}

#[tokio::test]
async fn a_read_is_dated_before_gh_answers() {
    let db = Mutex::new(test_db());
    mission(&db.lock(), "p1", "a", "2026-06-02T00:00:00+00:00");
    // Archived while `gh` was running: its merge may not be in the answer.
    let ask: Ask = ask!(|_| {
        std::thread::sleep(std::time::Duration::from_millis(5));
        db.lock().archive_workspace("a").unwrap();
        Some("[]".to_string())
    });
    assert!(read_recent(&db, "p1", Path::new(P), ask).await.is_some());
    let f = ever(&db);
    assert_eq!((f.unmerged, f.unchecked), (0, 1));
}

/// Case C: its pull request is older than the oldest of the 300, so the recent
/// read misses its merge. Asking by merge date finds it, however old its
/// branch, and what the rail reads later doesn't unsettle it.
#[tokio::test]
async fn case_c_a_merge_the_recent_read_misses_is_found_by_its_date() {
    let db = Mutex::new(test_db());
    for id in ["slow", "never-merged"] {
        mission(&db.lock(), "p1", id, &ago(40));
    }
    let (recent, slow) = (json!(others(RECENT_LIMIT)).to_string(), json!([pr("slow", &ago(1))]).to_string());
    assert!(read_recent(&db, "p1", Path::new(P), ask!(|_| Some(recent.clone()))).await.is_some());
    let since = at(&ago(30));
    let month = || onward(&db, since);
    assert_eq!((month().shipped, month().older_unchecked), (0, 2), "never quietly unshipped");
    let ask: Ask = ask!(|c: String| Some(if c.contains("--search") { slow.clone() } else { recent.clone() }));
    assert!(read_for_logbook(&db, "p1", Path::new(P), since, ask).await);
    let settled = |f: ProductionFigures| (f.shipped, f.older_unchecked, f.lead_median_secs);
    assert_eq!(settled(month()), (1, 0, Some(39 * 86_400)));
    assert!(read_recent(&db, "p1", Path::new(P), ask!(|_| Some(recent.clone()))).await.is_some());
    assert_eq!(settled(month()), (1, 0, Some(39 * 86_400)), "the rail reads in the middle of a visit");
    // Of all time the ones opened before that are still unknown.
    assert_eq!((ever(&db).shipped, ever(&db).unchecked), (1, 1));
}

#[test]
fn a_read_asks_only_for_what_was_never_read_whole() {
    let span = |from: &str, to: &str| Span { from: at(from), to: at(to) };
    let (start, now) = (at("2026-04-20T00:00:00Z"), at("2026-06-10T12:00:00Z"));
    let asks = |read| missing(read, start, now).into_iter().collect::<Vec<_>>();
    let [april, may, june] = [
        span("2026-04-20T00:00:00Z", "2026-05-01T00:00:00Z"),
        span("2026-05-01T00:00:00Z", "2026-06-01T00:00:00Z"),
        span("2026-06-01T00:00:00Z", "2026-06-10T12:00:00Z"),
    ];
    assert_eq!(asks(None), [(june, false), (may, false), (april, false)], "by calendar month, the newest first");
    let since_may = span("2026-05-01T00:00:00Z", "2026-06-09T00:00:00Z");
    let last_days = span("2026-06-06T00:00:00Z", "2026-06-10T12:00:00Z");
    assert_eq!(asks(Some(since_may)), [(last_days, true), (april, false)], "the last days again, and what is missing");
    assert_eq!(asks(Some(Span { to: now - 1000, ..since_may })), [(april, false)], "nothing again within the minute");
    assert_eq!(asks(Some(Span { from: 0, to: now })), []);
    assert_eq!(asks(Some(span("2026-01-01T00:00:00Z", "2026-02-01T00:00:00Z"))).len(), 3, "a read that ended before is no use");
    assert_eq!(missing(None, at("2025-12-15T00:00:00Z"), at("2026-01-15T00:00:00Z")).len(), 2, "across a year");

    // What is read whole stays one stretch.
    assert_eq!(may.joined(june), span("2026-05-01T00:00:00Z", "2026-06-10T12:00:00Z"));
    assert_eq!((april.joined(june), june.joined(april)), (june, june), "with a hole, the later one");
}

/// Runs the Logbook's read of a mission started `days` ago, with a repo that
/// merges `per_day` pull requests every day, and gives the searches it made.
async fn searches(db: &Mutex<Db>, days: i64, per_day: f64) -> Vec<(i64, i64, usize)> {
    let made = Mutex::new(Vec::new());
    let ask: Ask = ask!(|command: String| {
        // The recent read, which is full.
        let Some(span) = command.split("merged:").nth(1).and_then(|s| s.split('\'').next()) else {
            return Some(json!(others(RECENT_LIMIT)).to_string());
        };
        let (from, to) = (&span[..20], &span[22..]);
        let count = ((at(to) - at(from)) as f64 / 86_400_000.0 * per_day) as usize;
        made.lock().push((at(from), at(to), count));
        Some(json!(others(count.min(SEARCH_LIMIT))).to_string())
    });
    assert!(read_for_logbook(db, "p1", Path::new(P), at(&ago(days)), ask).await);
    let made = made.lock().clone();
    made
}

#[tokio::test]
async fn a_month_too_full_for_one_search_is_read_by_halves() {
    let db = Mutex::new(test_db());
    mission(&db.lock(), "p1", "a", &ago(20));
    let made = searches(&db, 20, 150.0).await;
    let whole: Vec<_> = made.iter().filter(|(_, _, n)| *n < SEARCH_LIMIT).collect();
    assert!(whole.len() < made.len(), "one was too full: {made:?}");
    let mut spans: Vec<(i64, i64)> = whole.iter().map(|(from, to, _)| (*from, *to)).collect();
    spans.sort();
    assert!(spans.windows(2).all(|w| w[0].1 == w[1].0), "no hole between them: {spans:?}");
    assert_eq!(ever(&db).unchecked, 0);

    // Around a stretch read before, on from it and back before it: each half
    // touches what is read, so none of it is lost.
    let db = Mutex::new(test_db());
    mission(&db.lock(), "p1", "a", &ago(20));
    db.lock().record_merges("p1", &[], Some(Span { from: at(&ago(12)), to: at(&ago(8)) })).unwrap();
    searches(&db, 20, 200.0).await;
    assert_eq!(ever(&db).unchecked, 0);

    // Too full however short: it gives up, and the mission stays unknown.
    let db = Mutex::new(test_db());
    mission(&db.lock(), "p1", "a", &ago(20));
    let made = searches(&db, 20, 1e9).await;
    assert!(made.len() <= SEARCHES_PER_READ && made.iter().all(|(_, _, n)| *n >= SEARCH_LIMIT), "{made:?}");
    assert_eq!((ever(&db).unmerged, ever(&db).unchecked), (0, 1));
}

#[tokio::test]
async fn a_long_past_is_read_a_year_at_a_time_and_goes_on_where_it_stopped() {
    let db = Mutex::new(test_db());
    mission(&db.lock(), "p1", "a", &ago(500));
    assert_eq!(searches(&db, 600, 1.0).await.len(), SEARCHES_PER_READ);
    assert_eq!(ever(&db).unchecked, 1);
    // Within the minute it asks for the months still missing, and no others.
    let rest = searches(&db, 600, 1.0).await;
    assert!((5..=6).contains(&rest.len()), "{}", rest.len());
    assert_eq!(ever(&db).unchecked, 0);
    assert_eq!(searches(&db, 600, 1.0).await.len(), 0, "all read, under a minute ago");
}

/// The last read ended long ago, and one visit doesn't reach today: the newest
/// merges are the ones missing, so it counts as not read.
#[tokio::test]
async fn a_read_that_stops_short_of_today_is_not_a_read() {
    let db = Mutex::new(test_db());
    mission(&db.lock(), "p1", "a", &ago(600));
    db.lock().record_merges("p1", &[], Some(Span { from: at(&ago(600)), to: at(&ago(500)) })).unwrap();
    let (full, few) = (json!(others(RECENT_LIMIT)).to_string(), json!(others(1)).to_string());
    let ask: Ask = ask!(|c: String| Some(if c.contains("--search") { few.clone() } else { full.clone() }));
    let read = || read_for_logbook(&db, "p1", Path::new(P), at(&ago(600)), ask);
    assert!(!read().await);
    assert!(read().await, "the next one gets there");
    assert_eq!(ever(&db).unchecked, 0);
}

#[tokio::test]
async fn a_failed_read_says_so_and_keeps_what_it_had() {
    let db = Mutex::new(test_db());
    mission(&db.lock(), "p1", "a", &ago(70));
    let since = at(&ago(70));
    assert!(!read_for_logbook(&db, "p1", Path::new(P), since, ask!(|_| None)).await);
    assert_eq!(db.lock().merges_read("p1").unwrap(), None);
    // The first month is read, the second fails.
    let (recent, asked) = (json!(others(RECENT_LIMIT)).to_string(), Mutex::new(0));
    let ask: Ask = ask!(|_| {
        *asked.lock() += 1;
        match *asked.lock() {
            1 => Some(recent.clone()),
            2 => Some("[]".into()),
            _ => None,
        }
    });
    assert!(!read_for_logbook(&db, "p1", Path::new(P), since, ask).await);
    assert!(db.lock().merges_read("p1").unwrap().is_some());
    assert_eq!(ever(&db).unchecked, 1);
    // Nothing is due: nothing is asked.
    assert!(read_for_logbook(&Mutex::new(test_db()), "p1", Path::new(P), since, ask!(|_| panic!("asked"))).await);
}

#[tokio::test]
async fn two_reads_of_a_project_never_run_at_once_and_the_second_finds_it_done() {
    let db = Mutex::new(test_db());
    mission(&db.lock(), "p1", "a", &ago(5));
    let asked = Mutex::new(0);
    let ask: Ask = &|_| {
        *asked.lock() += 1;
        Box::pin(async {
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
            Some(b"[]".to_vec())
        })
    };
    let read = || read_for_logbook(&db, "p1", Path::new(P), at(&ago(5)), ask);
    assert_eq!(tokio::join!(read(), read()), (true, true));
    assert_eq!(*asked.lock(), 1);
}

#[tokio::test]
async fn a_command_that_hangs_is_a_failed_read() {
    use crate::commands::shell_output_within;
    let run = |ms: u64, command: &str| {
        shell_output_within(std::time::Duration::from_millis(ms), "/bin/sh".into(), Path::new("/tmp"), command.into())
    };
    let started = std::time::Instant::now();
    assert_eq!(run(200, "sleep 20").await, None);
    assert!(started.elapsed().as_secs() < 10);
    // And it is stopped, not left running.
    let ran_on = tempfile::tempdir().unwrap().path().with_extension("ran-on");
    assert_eq!(run(100, &format!("sleep 1; : > '{}'", ran_on.display())).await, None);
    tokio::time::sleep(std::time::Duration::from_millis(1500)).await;
    assert!(!ran_on.exists());
    assert_eq!(run(10_000, "echo done").await.as_deref(), Some(b"done\n".as_slice()));
    assert_eq!(run(10_000, "echo half; exit 1").await, None);
}

#[test]
fn the_commands_ask_for_what_dates_a_merge() {
    let search = search_command(Span { from: at("2026-05-01T00:00:00Z"), to: at("2026-06-01T00:00:00.250Z") });
    assert!(search.ends_with(" --search 'merged:2026-05-01T00:00:00Z..2026-06-01T00:00:00Z' --limit 1000"), "{search}");
    assert!(recent_command().ends_with(" --limit 300"));
    for command in [recent_command(), search] {
        assert!(command.starts_with("gh pr list --state merged --json "), "{command}");
        for field in ["headRefName", "headRefOid", "mergedAt", "isCrossRepository", "headRepositoryOwner"] {
            assert!(command.contains(field), "{field}");
        }
    }
}

/// Five thousand missions, two runs and twenty ledger rows each. Run with
/// `--ignored --nocapture`: it prints how long one read takes.
#[test]
#[ignore = "a measurement, not a check"]
fn five_thousand_missions_are_read_in_one_query() {
    let db = test_db();
    db.conn_ref()
        .execute_batch(
            "BEGIN;
             CREATE TEMP TABLE n AS WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < 5000) SELECT i FROM c;
             INSERT INTO workspaces (id, project_id, name, branch, worktree_path, created_at, last_active)
               SELECT 'w' || i, 'p1', 'w', 'b' || i, '/tmp/wt/' || i, '', '' FROM n;
             INSERT INTO missions (id, workspace_id, project_id, intent, title, created_at, updated_at, pr_merged_at)
               SELECT 'm' || i, 'w' || i, 'p1', 'build', 't',
                      strftime('%Y-%m-%dT%H:%M:%S+00:00', '2026-07-01', '-' || (i % 180) || ' days'), '',
                      strftime('%Y-%m-%dT%H:%M:%S+00:00', '2026-07-01', '-' || (i % 180) || ' days', '+20 hours') FROM n;
             INSERT INTO runs (id, workspace_id, pipeline_id, status, created_at, mission_id)
               SELECT 'r' || i || '-' || k, 'w' || i, 'crew-' || (i % 7), 'completed', '', 'm' || i FROM n, (SELECT 1 k UNION SELECT 2);
             INSERT INTO run_stages (id, run_id, position, role, agent_model, substrate)
               SELECT 's' || r.id || '-' || p, r.id, p, 'plan', 'm', 'cli' FROM runs r, (SELECT 0 p UNION SELECT 1 UNION SELECT 2 UNION SELECT 3);
             INSERT INTO spend_events (ts_utc, surface, project_id, workspace_id, mission_id, source_id, model_raw, model, cost_usd)
               SELECT '', 'direct', 'p1', 'w' || i, 'm' || i, 'sr' || i || '-' || (1 + k % 2) || '-' || (k % 4), 'm', 'm', 0.1
               FROM n, (SELECT i AS k FROM n WHERE i <= 20);
             COMMIT;",
        )
        .unwrap();
    for (label, crew, from, before) in [
        ("30 days against the 30 before", None, "2026-06-01T00:00:00Z", Some("2026-05-02T00:00:00Z")),
        ("90 days against the 90 before", None, "2026-04-02T00:00:00Z", Some("2026-01-02T00:00:00Z")),
        ("90 days, one crew", Some("crew-3"), "2026-04-02T00:00:00Z", Some("2026-01-02T00:00:00Z")),
        ("all time", None, "2000-01-01T00:00:00Z", None),
    ] {
        let started = std::time::Instant::now();
        let rows = db.production_rows(None, crew, at(before.unwrap_or(from))).unwrap();
        let q = Question { from: at(from), to: at(TO), previous_from: before.map(at), crew, unread: &[] };
        let f = rows.metrics(q, &|_| true).current;
        println!("{label}: {:?}, {} missions, {} shipped, ${:.2}", started.elapsed(), f.missions, f.shipped, f.shipped_usd);
        assert!(f.shipped > 0 && f.shipped_priced == f.shipped);
    }
}
