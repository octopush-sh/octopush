use super::*;
use crate::db::Db;
use rusqlite::params;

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

fn pr(branch: &str, merged_at: &str) -> serde_json::Value {
    serde_json::json!({
        "headRefName": branch, "headRefOid": "a".repeat(40), "createdAt": "2026-01-01T00:00:00Z",
        "mergedAt": merged_at, "isCrossRepository": false,
    })
}

fn read(db: &Db, project: &str, prs: &[serde_json::Value], read_at: &str) {
    db.record_merges(project, &MergedRead::parse(prs, at(read_at)), &|_| false).unwrap();
}

/// A run of `crew` in mission `id`, whose review sent work back `loops` times.
fn run(db: &Db, id: &str, crew: &str, loops: usize) {
    let run = db.create_run(id, crew, "task", None, None, &[]).unwrap();
    db.conn_ref().execute("UPDATE runs SET status = 'completed' WHERE id = ?1", params![run]).unwrap();
    let mut stage = db.list_run_stages(&run).unwrap().pop().unwrap();
    stage.artifact = Some("{}".into());
    // A halted attempt that was resumed closes with no notes: not rework.
    db.archive_stage_attempt(&stage, None).unwrap();
    for _ in 0..loops {
        db.archive_stage_attempt(&stage, Some("tighten the error path")).unwrap();
    }
}

fn spend(db: &Db, mission: &str, usd: f64, basis: &str) {
    db.conn_ref()
        .execute(
            "INSERT INTO spend_events (ts_utc, surface, project_id, workspace_id, mission_id, model_raw, model, input_tokens, cost_usd, cost_basis)
             VALUES ('2026-05-01T00:00:00+00:00', 'direct', 'p1', ?1, ?1, 'm', 'm', 10, ?2, ?3)",
            params![mission, usd, basis],
        )
        .unwrap();
}

const FROM: &str = "2026-06-01T00:00:00.000Z";
const TO: &str = "2026-07-01T00:00:00.000Z";
const BEFORE: &str = "2026-05-02T00:00:00.000Z";

fn june(db: &Db, crew: Option<&str>) -> ProductionMetrics {
    db.production_metrics(Some("p1"), crew, FROM, TO, Some(BEFORE)).unwrap()
}

#[test]
fn an_empty_logbook_has_no_figures() {
    let m = june(&test_db(), None);
    assert_eq!(m, ProductionMetrics { crews: vec![], current: Default::default(), previous: Some(Default::default()) });
    assert_eq!(test_db().production_metrics(None, None, "2000-01-01T00:00:00+00:00", TO, None).unwrap().previous, None);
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
            .execute_batch("ALTER TABLE missions DROP COLUMN pr_merged_at; ALTER TABLE missions DROP COLUMN pr_checked_at;")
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
    mission(&db, "p1", "late", "2026-06-07T00:00:00+00:00");
    archive(&db, "dropped", "2026-06-08T00:00:00+00:00");
    archive(&db, "late", "2026-06-08T00:00:00+00:00");
    read(&db, "p1", &[pr("shipped", "2026-06-03T00:00:00Z")], "2026-06-09T00:00:00Z");
    let m = june(&db, None);
    let f = &m.current;
    assert_eq!((f.missions, f.opened, f.shipped, f.unmerged, f.unchecked), (4, 3, 1, 2, 0));
    assert_eq!(m.previous.unwrap().opened, 1, "the shipped one was opened the period before");
    // Its pull request merged after it was archived.
    read(&db, "p1", &[pr("late", "2026-06-10T00:00:00Z"), pr("shipped", "2026-06-03T00:00:00Z")], "2026-06-11T00:00:00Z");
    let f = june(&db, None).current;
    assert_eq!((f.missions, f.shipped, f.unmerged), (4, 2, 1));
}

#[test]
fn an_archived_mission_is_unmerged_only_once_a_read_since_says_so() {
    let db = test_db();
    mission(&db, "p1", "a", "2026-06-02T00:00:00+00:00");
    read(&db, "p1", &[], "2026-06-03T00:00:00Z");
    assert_eq!(june(&db, None).current.unchecked, 0, "open, and read since it started");
    archive(&db, "a", "2026-06-04T00:00:00+00:00");
    let f = june(&db, None).current;
    assert_eq!((f.unmerged, f.unchecked), (0, 1), "it may have merged after that read");
    read(&db, "p1", &[], "2026-06-05T00:00:00Z");
    let f = june(&db, None).current;
    assert_eq!((f.unmerged, f.unchecked), (1, 0));
    // One opened after the last read has had nothing to miss yet.
    mission(&db, "p1", "new", "2026-06-06T00:00:00+00:00");
    assert_eq!(june(&db, None).current.unchecked, 0);
}

#[test]
fn a_full_answer_says_nothing_of_missions_older_than_its_oldest_pull_request() {
    let db = test_db();
    mission(&db, "p1", "before", "2026-06-02T00:00:00+00:00");
    mission(&db, "p1", "after", "2026-06-12T00:00:00+00:00");
    let full: Vec<_> = (0..MERGED_READ_LIMIT)
        .map(|i| {
            let mut v = pr(&format!("other-{i}"), "2026-06-14T00:00:00Z");
            v["createdAt"] = "2026-06-10T00:00:00Z".into();
            v
        })
        .collect();
    read(&db, "p1", &full, "2026-06-15T00:00:00Z");
    let checked = |id: &str| -> Option<String> {
        db.conn_ref().query_row("SELECT pr_checked_at FROM missions WHERE id = ?1", params![id], |r| r.get(0)).unwrap()
    };
    assert_eq!((checked("before"), checked("after").is_some()), (None, true));
    assert_eq!(june(&db, None).current.unchecked, 1);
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
}

#[test]
fn a_merge_belongs_to_the_mission_that_was_running_and_a_fork_needs_its_commit_here() {
    let m = |id: &str, ws: &str, created: &str| BranchMission {
        id: id.into(),
        workspace_id: ws.into(),
        branch: "fix-typo".into(),
        created_at: at(created),
        merged: false,
    };
    let missions = [m("first", "w", "2026-06-01T00:00:00Z"), m("second", "w", "2026-06-10T00:00:00Z")];
    let before = MergedRead::parse(&[pr("fix-typo", "2026-05-01T00:00:00Z")], 0);
    assert_eq!(first_merges(&missions, &before, &|_| true), vec![], "merged before either started");
    let between = MergedRead::parse(&[pr("fix-typo", "2026-06-05T00:00:00Z")], 0);
    assert_eq!(first_merges(&missions, &between, &|_| false), vec![("first".into(), at("2026-06-05T00:00:00Z"))]);
    let mut fork = pr("fix-typo", "2026-06-12T00:00:00Z");
    fork["isCrossRepository"] = true.into();
    let fork = MergedRead::parse(&[fork], 0);
    assert_eq!(first_merges(&missions, &fork, &|_| false), vec![], "somebody else's branch of the same name");
    assert_eq!(first_merges(&missions, &fork, &|_| true).len(), 1);
}

#[test]
fn rework_adds_up_every_run_of_a_mission_and_first_pass_needs_a_crew() {
    let db = test_db();
    for crew in ["one", "two"] {
        db.conn_ref()
            .execute_batch(&format!(
                "INSERT INTO pipelines (id, name, created_at) VALUES ('{crew}', 'Crew {crew}', '');
                 INSERT INTO pipeline_stages (id, pipeline_id, position, role, agent_model, substrate)
                 VALUES ('stage-{crew}', '{crew}', 0, 'plan', 'm', 'api');"
            ))
            .unwrap();
    }
    let (one, two) = ("one", "two");
    for id in ["clean", "two-runs", "by-hand"] {
        mission(&db, "p1", id, "2026-06-02T00:00:00+00:00");
    }
    run(&db, "clean", one, 0);
    run(&db, "two-runs", one, 1);
    run(&db, "two-runs", two, 2);
    db.create_run("by-hand", two, "a draft never started", None, None, &[]).unwrap();
    read(&db, "p1", &["clean", "two-runs", "by-hand"].map(|b| pr(b, "2026-06-03T00:00:00Z")), "2026-06-04T00:00:00Z");
    let m = june(&db, None);
    let f = &m.current;
    assert_eq!((f.shipped, f.crewed, f.first_pass, f.send_backs), (3, 2, 1, 3));
    let names: Vec<&str> = m.crews.iter().map(|c| c.name.as_str()).collect();
    assert_eq!(names, ["Crew one", "Crew two"]);
    // Per crew: the missions it ran in, whole.
    let f = june(&db, Some(two)).current;
    assert_eq!((f.missions, f.crewed, f.first_pass, f.send_backs), (1, 1, 0, 3));
    let gone = june(&db, Some("gone"));
    assert_eq!(gone.current.missions, 0);
    assert!(gone.crews.iter().any(|c| c.id == "gone" && c.name == "Deleted crew"), "the chosen crew stays on offer");
}

#[test]
fn an_unknown_cost_is_left_out_and_never_zero() {
    let db = test_db();
    for id in ["priced", "part-unpriced", "plan-zero", "nothing"] {
        mission(&db, "p1", id, "2026-06-02T00:00:00+00:00");
    }
    for id in ["dropped", "dropped-unpriced"] {
        mission(&db, "p1", id, "2026-06-02T00:00:00+00:00");
        archive(&db, id, "2026-06-03T00:00:00+00:00");
    }
    // Work a Claude plan covers is booked at API rates, like any other row,
    // and counts whole, whenever it was spent.
    spend(&db, "priced", 1.5, "computed");
    spend(&db, "priced", 2.0, "provider");
    spend(&db, "part-unpriced", 4.0, "computed");
    spend(&db, "part-unpriced", 0.0, "unpriced");
    spend(&db, "plan-zero", 0.0, "subscription");
    spend(&db, "dropped", 0.75, "computed");
    spend(&db, "dropped-unpriced", 0.0, "unpriced");
    let shipped = ["priced", "part-unpriced", "plan-zero", "nothing"].map(|b| pr(b, "2026-06-03T00:00:00Z"));
    read(&db, "p1", &shipped, "2026-06-04T00:00:00Z");
    let f = june(&db, None).current;
    assert_eq!((f.shipped, f.shipped_priced, f.shipped_usd), (4, 1, 3.5));
    assert_eq!((f.unmerged, f.unmerged_priced, f.unmerged_usd), (2, 1, 0.75));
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
    let m = june(&db, None);
    assert_eq!((m.current.opened, m.previous.unwrap().opened), (3, 1), "each instant is in exactly one period");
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
    db.insert_project("p2", "other", "/tmp/octo-other").unwrap();
    mission(&db, "p2", "elsewhere", "2026-06-02T00:00:00+00:00");
    assert_eq!(june(&db, None).current.missions, 1);
    assert_eq!(db.production_metrics(None, None, FROM, TO, None).unwrap().current.missions, 2, "all projects");
    // A deleted workspace takes its mission with it, and its runs.
    db.delete_workspace("counted").unwrap();
    assert_eq!(june(&db, None).current.missions, 0);
}

#[test]
fn the_merged_read_asks_for_what_dates_a_merge() {
    let cmd = crate::commands::merged_prs_command();
    for field in ["headRefName", "headRefOid", "createdAt", "mergedAt", "isCrossRepository"] {
        assert!(cmd.contains(field), "{field} in {cmd}");
    }
    assert!(cmd.ends_with("--limit 300"), "{cmd}");
    // Every read of them is kept, whichever command asked.
    assert!(include_str!("../commands.rs").contains("db.lock().record_merges(project_id, &read, &is_local)"));
}

#[test]
fn a_commit_is_local_only_when_the_repository_holds_it() {
    let dir = tempfile::tempdir().unwrap();
    let repo = git2::Repository::init(dir.path()).unwrap();
    let tree = repo.find_tree(repo.index().unwrap().write_tree().unwrap()).unwrap();
    let who = git2::Signature::now("sample-person", "sample@example.com").unwrap();
    let head = repo.commit(Some("HEAD"), &who, &who, "first", &tree, &[]).unwrap().to_string();
    let has = |sha: &str| crate::git_ops::has_commit(dir.path(), sha);
    assert!(has(&head));
    assert!(!has(&"a".repeat(40)) && !has("") && !has("not a sha"));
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
             INSERT INTO missions (id, workspace_id, project_id, intent, title, created_at, updated_at, pr_merged_at, pr_checked_at)
               SELECT 'm' || i, 'w' || i, 'p1', 'build', 't',
                      strftime('%Y-%m-%dT%H:%M:%S+00:00', '2026-07-01', '-' || (i % 180) || ' days'), '',
                      strftime('%Y-%m-%dT%H:%M:%S+00:00', '2026-07-01', '-' || (i % 180) || ' days', '+20 hours'),
                      '2026-07-01T00:00:00+00:00' FROM n;
             INSERT INTO runs (id, workspace_id, pipeline_id, status, created_at, mission_id)
               SELECT 'r' || i || '-' || k, 'w' || i, 'crew-' || (i % 7), 'completed', '', 'm' || i FROM n, (SELECT 1 k UNION SELECT 2);
             INSERT INTO run_stages (id, run_id, position, role, agent_model, substrate)
               SELECT 's' || r.id || '-' || p, r.id, p, 'plan', 'm', 'cli' FROM runs r, (SELECT 0 p UNION SELECT 1 UNION SELECT 2 UNION SELECT 3);
             INSERT INTO stage_iterations (id, run_id, stage_id, iteration, role, agent_model, status, artifact, closing_feedback, created_at)
               SELECT 'i' || s.id, s.run_id, s.id, 1, 'plan', 'm', 'done', printf('%.4000c', 'x'), CASE WHEN s.position = 3 THEN 'again' END, '' FROM run_stages s;
             INSERT INTO spend_events (ts_utc, surface, project_id, workspace_id, mission_id, model_raw, model, cost_usd)
               SELECT '', 'direct', 'p1', 'w' || i, 'm' || i, 'm', 'm', 0.1 FROM n, (SELECT i AS k FROM n WHERE i <= 20);
             COMMIT;",
        )
        .unwrap();
    for (label, from, before) in [
        ("30 days against the 30 before", "2026-06-01T00:00:00Z", Some("2026-05-02T00:00:00Z")),
        ("90 days against the 90 before", "2026-04-02T00:00:00Z", Some("2026-01-02T00:00:00Z")),
        ("all time", "2000-01-01T00:00:00Z", None),
    ] {
        let started = std::time::Instant::now();
        let m = db.production_metrics(None, None, from, TO, before).unwrap();
        println!("{label}: {:?}, {} missions, {} shipped", started.elapsed(), m.current.missions, m.current.shipped);
        assert!(m.current.shipped > 0 && m.current.send_backs > 0);
    }
}
