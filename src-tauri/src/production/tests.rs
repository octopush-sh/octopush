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
    db.record_merges(project, &parse(prs, &[])).unwrap();
    db.set_merges_read(project, Some(Span { from: 0, to: at(read_at) }));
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

fn question(crew: Option<&str>) -> Question<'_> {
    Question { from: at(FROM), to: at(TO), previous_from: Some(at(BEFORE)), crew }
}

fn june(db: &Db, crew: Option<&str>) -> ProductionMetrics {
    db.production_rows(Some("p1"), crew, at(BEFORE)).unwrap().metrics(question(crew), &|_| true)
}

/// The period before, of `june`.
fn may(db: &Db) -> ProductionFigures {
    june(db, None).compared.unwrap().before
}

/// The time from `from` up to now.
fn onward(db: &Mutex<Db>, from: i64) -> ProductionMetrics {
    let q = Question { from, to: chrono::Utc::now().timestamp_millis(), previous_from: None, crew: None };
    db.lock().production_rows(None, None, from).unwrap().metrics(q, &|_| true)
}

fn ever(db: &Mutex<Db>) -> ProductionFigures {
    onward(db, 0).current
}

/// Why each project left out is.
fn whys(m: &ProductionMetrics) -> Vec<Why> {
    m.left_out.iter().map(|p| p.why).collect()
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
    let all_time = Question { previous_from: None, ..question(None) };
    assert_eq!(test_db().production_rows(None, None, 0).unwrap().metrics(all_time, &|_| true).compared, None);
}

#[test]
fn the_backend_refuses_the_metrics_without_pro() {
    use crate::entitlement::Entitlement;
    let db = Mutex::new(test_db());
    let ask = |plan| crate::commands::production_metrics_in(&Entitlement::for_plan(plan), &db, None, question(None));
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
fn a_database_from_before_the_column_loads_and_what_was_read_is_never_stored() {
    let tmp = tempfile::NamedTempFile::new().unwrap();
    {
        let db = Db::open(tmp.path()).unwrap();
        db.insert_project("p1", "sample-project", P).unwrap();
        mission(&db, "p1", "old", "2026-06-02T00:00:00+00:00");
        archive(&db, "old", "2026-06-03T00:00:00+00:00");
        db.conn_ref().execute_batch("ALTER TABLE missions DROP COLUMN pr_merged_at;").unwrap();
    }
    let db = Db::open(tmp.path()).unwrap();
    assert_eq!(db.get_mission("old").unwrap().unwrap().title, "old", "the old row loads");
    let f = june(&db, None).current;
    assert_eq!((f.missions, f.opened, f.shipped, f.unmerged, f.not_known), (1, 1, 0, 0, 1), "not known, never unmerged");
    read(&db, "p1", &[], "2026-06-20T00:00:00Z");
    assert_eq!((june(&db, None).current.unmerged, whys(&june(&db, None))), (1, vec![]));
    drop(db);
    // Another session trusts no read it didn't make.
    let db = Db::open(tmp.path()).unwrap();
    assert_eq!((june(&db, None).current.not_known, whys(&june(&db, None))), (1, vec![Why::Failed]));
    // Its read dates it: the app was closed when it merged.
    read(&db, "p1", &[pr("old", "2026-06-02T12:00:00Z")], "2026-06-20T00:00:00Z");
    let f = june(&db, None).current;
    assert_eq!((f.shipped, f.not_known, f.lead_median_secs), (1, 0, Some(12 * 3600)));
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
    assert_eq!((f.missions, f.opened, f.shipped, f.unmerged, f.not_known, f.without_merge), (3, 2, 1, 1, 0, 2));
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
}

/// Case B: archived while its pull request is in review, merged the next day.
#[test]
fn case_b_an_archived_mission_that_merges_later_leaves_the_unmerged_spend() {
    let db = test_db();
    mission(&db, "p1", "b", "2026-06-02T00:00:00+00:00");
    spend(&db, "b", "talk", "b", 9.0, "computed");
    read(&db, "p1", &[], "2026-06-03T00:00:00Z");
    archive(&db, "b", "2026-06-04T00:00:00+00:00");
    let m = june(&db, None);
    assert_eq!((m.current.unmerged, m.current.not_known), (0, 1), "no read since it was archived");
    assert_eq!(whys(&m), [Why::Unfinished]);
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
    assert_eq!((m.current.missions, ids(&m.to_read), whys(&m)), (0, vec!["p1"], vec![Why::Failed]));
    read(&db, "p1", &[], "2026-05-13T00:00:00Z");
    assert_eq!((may(&db).unmerged, whys(&june(&db, None))), (1, vec![]));
}

/// Opened before both periods and still open, it may have merged in either.
#[test]
fn an_older_mission_still_open_is_read_for_and_counted_once_it_merges() {
    let db = test_db();
    mission(&db, "p1", "april", "2026-04-10T00:00:00+00:00");
    mission(&db, "p1", "april-archived", "2026-04-10T00:00:00+00:00");
    archive(&db, "april-archived", "2026-04-12T00:00:00+00:00");
    let rows = db.production_rows(Some("p1"), None, at(BEFORE)).unwrap();
    assert_eq!(rows.read_from(at(BEFORE)), Some(at(BEFORE)), "no earlier than the periods");
    let m = june(&db, None);
    assert_eq!((ids(&m.to_read), whys(&m), m.current.missions), (vec!["p1"], vec![Why::Failed], 0), "it isn't one of the period's");
    // Read since June: May is still missing. Since the periods began: none is.
    for (from, left_out) in [(FROM, vec![Why::Unfinished]), (BEFORE, vec![])] {
        db.set_merges_read("p1", Some(Span { from: at(from), to: at("2026-06-20T00:00:00Z") }));
        assert_eq!(whys(&june(&db, None)), left_out, "{from}");
    }
    read(&db, "p1", &[pr("april", "2026-06-10T00:00:00Z")], "2026-06-21T00:00:00Z");
    assert_eq!((june(&db, None).current.shipped, whys(&june(&db, None))), (1, vec![]));
}

#[test]
fn a_mission_ships_once_at_its_first_merge_and_stays_shipped_when_reopened() {
    let db = test_db();
    mission(&db, "p1", "a", "2026-06-02T00:00:00+00:00");
    // Two pull requests from its branch, the latest first, as `gh` lists them.
    read(&db, "p1", &[pr("a", "2026-06-20T00:00:00Z"), pr("a", "2026-06-04T00:00:00Z")], "2026-06-21T00:00:00Z");
    archive(&db, "a", "2026-06-21T00:00:00+00:00");
    db.restore_workspace("a").unwrap();
    archive(&db, "a", "2026-06-25T00:00:00+00:00");
    read(&db, "p1", &[pr("a", "2026-06-24T00:00:00Z")], "2026-06-26T00:00:00Z");
    let f = june(&db, None).current;
    assert_eq!((f.missions, f.shipped, f.unmerged), (1, 1, 0));
    assert_eq!(f.lead_median_secs, Some(2 * 86_400), "the first merge, not the last");
    // Each visit reads from its start again: an earlier one takes its place.
    let rows = db.production_rows(Some("p1"), None, at(BEFORE)).unwrap();
    assert_eq!((ids(&june(&db, None).to_read), rows.read_from(at(TO))), (vec!["p1"], Some(at("2026-06-02T00:00:00Z"))));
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
        let q = Question { from: 0, to: 100 * hour, previous_from: None, crew: None };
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
    read(&db, "p1", &[], "2026-07-02T00:00:00Z");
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

/// Two projects ship six missions in May and six in June. The second one's
/// June merges are the ones nobody read: counted, it would say "fewer
/// shipped", 6 against 12, where the truth is 12 and 12.
#[test]
fn a_project_whose_newest_merges_are_missing_is_left_out_of_the_comparison() {
    const Q: &str = "/tmp/octo-second";
    let set_up = || {
        let db = test_db();
        db.insert_project("p2", "second", Q).unwrap();
        for project in ["p1", "p2"] {
            for i in 0..6 {
                mission(&db, project, &format!("{project}-may-{i}"), "2026-05-10T00:00:00+00:00");
                mission(&db, project, &format!("{project}-june-{i}"), "2026-06-10T00:00:00+00:00");
            }
        }
        let merged = |project: &str, month: &str| -> Vec<Value> {
            (0..6).map(|i| pr(&format!("{project}-{month}-{i}"), if month == "may" { "2026-05-11T00:00:00Z" } else { "2026-06-11T00:00:00Z" })).collect()
        };
        read(&db, "p1", &[merged("p1", "may"), merged("p1", "june")].concat(), "2026-06-20T00:00:00Z");
        read(&db, "p2", &merged("p2", "may"), "2026-05-20T00:00:00Z");
        (db, merged("p2", "june"))
    };
    let all = |db: &Db, hosted: bool| {
        db.production_rows(None, None, at(BEFORE)).unwrap().metrics(question(None), &|path| hosted || path == P)
    };
    for (why, due) in [(Why::Closed, false), (Why::NotOnGithub, false), (Why::Failed, true), (Why::Unfinished, true)] {
        let (db, june) = set_up();
        match why {
            Why::Closed => db.close_project("p2").unwrap(),
            Why::Unfinished => db.set_merges_read("p2", Some(Span { from: at("2026-06-15T00:00:00Z"), to: at("2026-06-20T00:00:00Z") })),
            _ => db.set_merges_read("p2", None),
        }
        let m = all(&db, why != Why::NotOnGithub);
        assert_eq!(m.left_out, [LeftOut { name: "second".into(), why }]);
        let c = m.compared.unwrap();
        assert_eq!((c.now.shipped, c.before.shipped), (6, 6), "{why:?}: as many, not fewer");
        assert_eq!((m.current.missions, m.current.opened, m.current.shipped, m.current.unmerged, m.current.not_known), (12, 12, 6, 0, 6));
        assert_eq!(ids(&m.to_read), if due { vec!["p1", "p2"] } else { vec!["p1"] }, "{why:?}");
        // With every merge recorded nothing is missing, read or not.
        db.record_merges("p2", &parse(&june, &[])).unwrap();
        let m = all(&db, why != Why::NotOnGithub);
        let c = m.compared.unwrap();
        assert_eq!((m.left_out, c.now.shipped, c.before.shipped), (vec![], 12, 12), "{why:?}");
    }
    // Read once, a host this can't name (an enterprise GitHub) is in reach.
    let (db, _) = set_up();
    assert_eq!(ids(&all(&db, false).to_read), ["p1", "p2"]);
}

#[test]
fn the_projects_left_out_come_by_name() {
    let db = test_db();
    for (id, name) in [("p2", "zeta"), ("p3", "Alpha")] {
        db.insert_project(id, name, &format!("/tmp/octo-{id}")).unwrap();
        mission(&db, id, name, "2026-06-02T00:00:00+00:00");
        db.close_project(id).unwrap();
    }
    let m = db.production_rows(None, None, at(BEFORE)).unwrap().metrics(question(None), &|_| true);
    assert_eq!(m.left_out.iter().map(|p| p.name.as_str()).collect::<Vec<_>>(), ["Alpha", "zeta"]);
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
    assert_eq!((f.unmerged, f.not_known), (0, 1));
}

/// The searches `read_for_logbook` makes since `since` in a repo whose recent
/// read is full, as `(from, to)`; `answer` gives each search its answer.
async fn searches(db: &Mutex<Db>, since: &str, answer: impl Fn(usize) -> Option<Vec<Value>> + Send + Sync) -> Vec<(i64, i64)> {
    let made = Mutex::new(Vec::new());
    let ask: Ask = ask!(|command: String| {
        let Some(span) = command.split("merged:").nth(1) else { return Some(json!(others(RECENT_LIMIT)).to_string()) };
        made.lock().push((at(&span[..20]), at(&span[22..42])));
        let n = made.lock().len();
        answer(n).map(|prs| json!(prs).to_string())
    });
    read_for_logbook(db, "p1", Path::new(P), at(since), ask).await.unwrap();
    made.into_inner()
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
    let recent = json!(others(RECENT_LIMIT)).to_string();
    let rail: Ask = ask!(|_| Some(recent.clone()));
    let month = || {
        let m = onward(&db, at(&ago(30)));
        (m.current.shipped, m.current.lead_median_secs, whys(&m))
    };
    assert!(read_recent(&db, "p1", Path::new(P), rail).await.is_some());
    assert_eq!(month(), (0, None, vec![Why::Failed]), "never quietly unshipped");
    searches(&db, &ago(30), |_| Some(vec![pr("slow", &ago(1))])).await;
    assert_eq!(month(), (1, Some(39 * 86_400), vec![]));
    assert!(read_recent(&db, "p1", Path::new(P), rail).await.is_some());
    assert_eq!(month(), (1, Some(39 * 86_400), vec![]), "the rail reads in the middle of a visit");
    // Of all time, what was open before that is still not known.
    assert_eq!((ever(&db).shipped, ever(&db).not_known), (1, 1));
}

#[test]
fn a_search_is_a_calendar_month() {
    let span = |from: &str, to: &str| Span { from: at(from), to: at(to) };
    assert_eq!(
        months(at("2025-11-20T00:00:00Z"), at("2026-01-10T12:00:00Z")),
        [
            span("2025-11-20T00:00:00Z", "2025-12-01T00:00:00Z"),
            span("2025-12-01T00:00:00Z", "2026-01-01T00:00:00Z"),
            span("2026-01-01T00:00:00Z", "2026-01-10T12:00:00Z"),
        ]
    );
}

/// A month with more merges than one search shows ends the read: it says
/// nothing of that month, nor of the ones before it.
#[tokio::test]
async fn a_month_too_full_for_one_search_ends_the_read() {
    let db = Mutex::new(test_db());
    mission(&db.lock(), "p1", "old", &ago(70));
    mission(&db.lock(), "p1", "old-merged", &ago(70));
    mission(&db.lock(), "p1", "new", &ago(0));
    for id in ["old", "new"] {
        archive(&db.lock(), id, &ago(0));
    }
    let made = searches(&db, &ago(70), |n| {
        // What the full one does show is kept.
        Some(if n == 2 { [vec![pr("old-merged", &ago(69))], others(SEARCH_LIMIT - 1)].concat() } else { vec![] })
    })
    .await;
    assert_eq!(made.len(), 2, "the newest month, then the full one");
    let m = onward(&db, 0);
    assert_eq!((m.current.shipped, m.current.unmerged, m.current.not_known, whys(&m)), (1, 1, 1, vec![Why::Unfinished]));
}

/// Nothing reaches past a year: older missions stay not known, visit after
/// visit, and the newer ones are told.
#[tokio::test]
async fn a_visit_reads_a_year_at_most() {
    let db = Mutex::new(test_db());
    for (id, days) in [("old", 500), ("new", 5)] {
        mission(&db.lock(), "p1", id, &ago(days));
        archive(&db.lock(), id, &ago(0));
    }
    for _ in 0..2 {
        let made = searches(&db, &ago(600), |_| Some(vec![])).await;
        assert_eq!(made.len(), SEARCHES_PER_READ);
        assert!(made.windows(2).all(|w| w[0].0 == w[1].1), "one after another, the newest first: {made:?}");
        assert_eq!((ever(&db).unmerged, ever(&db).not_known), (1, 1));
    }
}

#[tokio::test]
async fn a_failed_read_leaves_the_project_out_whatever_was_read_before() {
    let db = Mutex::new(test_db());
    mission(&db.lock(), "p1", "a", &ago(70));
    let whole = || {
        let long_ago = chrono::Utc::now().timestamp_millis() - 61_000;
        db.lock().set_merges_read("p1", Some(Span { from: 0, to: long_ago }));
        assert_eq!(whys(&onward(&db, 0)), []);
    };
    whole();
    read_for_logbook(&db, "p1", Path::new(P), at(&ago(70)), ask!(|_| None)).await.unwrap();
    assert_eq!(whys(&onward(&db, 0)), [Why::Failed], "the recent read");
    whole();
    let made = searches(&db, &ago(70), |n| (n == 1).then(Vec::new)).await;
    assert_eq!((made.len(), whys(&onward(&db, 0))), (2, vec![Why::Failed]), "the second month");
    // Nothing to read for: nothing is asked.
    read_for_logbook(&Mutex::new(test_db()), "p1", Path::new(P), 0, ask!(|_| panic!("asked"))).await.unwrap();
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
    let (one, two) = tokio::join!(read(), read());
    assert!(one.is_ok() && two.is_ok());
    assert_eq!(*asked.lock(), 1);
    // A minute later there may be more, and a read of less isn't enough.
    let now = chrono::Utc::now().timestamp_millis();
    for (n, span) in [(2, Span { from: 0, to: now - 61_000 }), (3, Span { from: now - 1000, to: now })] {
        db.lock().set_merges_read("p1", Some(span));
        read().await.unwrap();
        assert_eq!(*asked.lock(), n);
    }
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
        let q = Question { from: at(from), to: at(TO), previous_from: before.map(at), crew };
        let f = rows.metrics(q, &|_| true).current;
        println!("{label}: {:?}, {} missions, {} shipped, ${:.2}", started.elapsed(), f.missions, f.shipped, f.shipped_usd);
        assert!(f.shipped > 0 && f.shipped_priced == f.shipped);
    }
}
