"""Hard-delete soft-deleted Gym rows (Gym.isDeleted = True) and dependent records.

Defaults to dry-run mode. Pass `--execute` to run deletions in a single
transaction. Inspects `information_schema` to discover every FK referencing
`Gym` (directly or transitively through child tables) whose delete rule is NOT
`CASCADE`, and deletes those child rows in dependency order before deleting
`Gym` rows.
"""

import argparse
import os
import sys
from collections import defaultdict, deque
from dataclasses import dataclass

import sqlalchemy as sa

FK_INSPECT_SQL = """
SELECT
    tc.table_name AS child_table,
    kcu.column_name AS child_column,
    ccu.table_name AS parent_table,
    ccu.column_name AS parent_column,
    rc.delete_rule AS delete_rule,
    tc.constraint_name AS constraint_name,
    kcu.ordinal_position AS ordinal_position
FROM information_schema.table_constraints tc
JOIN information_schema.referential_constraints rc
    ON tc.constraint_schema = rc.constraint_schema
   AND tc.constraint_name = rc.constraint_name
JOIN information_schema.key_column_usage kcu
    ON tc.constraint_schema = kcu.constraint_schema
   AND tc.constraint_name = kcu.constraint_name
JOIN information_schema.key_column_usage ccu
    ON rc.unique_constraint_schema = ccu.constraint_schema
   AND rc.unique_constraint_name = ccu.constraint_name
   AND kcu.ordinal_position = ccu.ordinal_position
WHERE tc.constraint_type = 'FOREIGN KEY'
  AND tc.table_schema = current_schema()
ORDER BY tc.table_name, tc.constraint_name, kcu.ordinal_position;
"""


@dataclass
class ForeignKeyEdge:
    constraint_name: str
    child_table: str
    parent_table: str
    delete_rule: str
    column_pairs: list[tuple[str, str]]


def _q(ident: str) -> str:
    return '"' + ident.replace('"', '""') + '"'


def _normalize_sync_url(url: str) -> str:
    if url.startswith("postgres://"):
        url = "postgresql://" + url[len("postgres://") :]
    if url.startswith("postgresql+asyncpg://"):
        url = "postgresql://" + url[len("postgresql+asyncpg://") :]
    if url.startswith("postgresql://"):
        url = url.replace("postgresql://", "postgresql+psycopg2://", 1)
    return url


def _get_database_url() -> str:
    url = os.environ.get("DATABASE_URL", "").strip()
    if not url:
        try:
            from dotenv import load_dotenv

            load_dotenv()
            url = os.environ.get("DATABASE_URL", "").strip()
        except ImportError:
            pass
    if not url:
        print("ERROR: DATABASE_URL environment variable is not set.", file=sys.stderr)
        sys.exit(2)
    return _normalize_sync_url(url)


def _load_fk_edges(conn: sa.Connection) -> list[ForeignKeyEdge]:
    rows = conn.execute(sa.text(FK_INSPECT_SQL)).fetchall()
    grouped: dict[tuple[str, str], ForeignKeyEdge] = {}
    for row in rows:
        key = (row.child_table, row.constraint_name)
        if key not in grouped:
            grouped[key] = ForeignKeyEdge(
                constraint_name=row.constraint_name,
                child_table=row.child_table,
                parent_table=row.parent_table,
                delete_rule=row.delete_rule,
                column_pairs=[],
            )
        grouped[key].column_pairs.append((row.child_column, row.parent_column))
    return list(grouped.values())


def _plan_child_deletions(edges: list[ForeignKeyEdge]) -> list[tuple[str, str]]:
    """Return [(table_name, where_sql), ...] in dependency (leaf-first) order.

    Includes every table reachable from 'Gym' that has at least one FK
    (direct or transitive) whose delete_rule is not 'CASCADE'.
    """
    children_of: dict[str, list[ForeignKeyEdge]] = defaultdict(list)
    parents_of: dict[str, list[ForeignKeyEdge]] = defaultdict(list)
    for edge in edges:
        if edge.child_table == edge.parent_table:
            continue
        children_of[edge.parent_table].append(edge)
        parents_of[edge.child_table].append(edge)

    # BFS from Gym to discover all reachable tables and shortest distance to Gym.
    distance: dict[str, int] = {"Gym": 0}
    nearest_edge: dict[str, ForeignKeyEdge] = {}
    queue: deque[str] = deque(["Gym"])
    while queue:
        parent = queue.popleft()
        for edge in children_of.get(parent, ()):
            child = edge.child_table
            if child not in distance:
                distance[child] = distance[parent] + 1
                nearest_edge[child] = edge
                queue.append(child)

    reachable_children = {t for t in distance if t != "Gym"}
    if not reachable_children:
        return []

    # Topological sort on reachable_children: edge child -> parent means
    # child must be deleted before parent.
    adj: dict[str, set[str]] = {t: set() for t in reachable_children}
    in_degree: dict[str, int] = {t: 0 for t in reachable_children}
    for child in reachable_children:
        for edge in parents_of.get(child, ()):
            parent = edge.parent_table
            if parent in reachable_children and parent not in adj[child]:
                adj[child].add(parent)
                in_degree[parent] += 1

    topo_queue: deque[str] = deque(sorted(t for t, deg in in_degree.items() if deg == 0))
    topo_order: list[str] = []
    while topo_queue:
        node = topo_queue.popleft()
        topo_order.append(node)
        for parent in sorted(adj[node]):
            in_degree[parent] -= 1
            if in_degree[parent] == 0:
                topo_queue.append(parent)

    if len(topo_order) != len(reachable_children):
        unresolved = sorted(set(reachable_children) - set(topo_order))
        raise RuntimeError(f"Cycle detected in foreign-key dependency graph: {unresolved}")

    where_cache: dict[str, str] = {"Gym": "id IN :gym_ids"}

    def build_where(table: str) -> str:
        if table in where_cache:
            return where_cache[table]
        edge = nearest_edge[table]
        parent = edge.parent_table
        pairs = edge.column_pairs
        if parent == "Gym" and pairs == [("gymId", "id")]:
            expr = f"{_q('gymId')} IN :gym_ids"
        elif parent == "Gym" and len(pairs) == 1 and pairs[0][1] == "id":
            expr = f"{_q(pairs[0][0])} IN :gym_ids"
        elif len(pairs) == 1:
            c_col, p_col = pairs[0]
            expr = (
                f"{_q(c_col)} IN (SELECT {_q(p_col)} FROM {_q(parent)} "
                f"WHERE {build_where(parent)})"
            )
        else:
            c_cols = ", ".join(_q(c) for c, _ in pairs)
            p_cols = ", ".join(_q(p) for _, p in pairs)
            expr = (
                f"({c_cols}) IN (SELECT {p_cols} FROM {_q(parent)} "
                f"WHERE {build_where(parent)})"
            )
        where_cache[table] = expr
        return expr

    plan: list[tuple[str, str]] = []
    for table in topo_order:
        has_non_cascade = any(
            edge.parent_table in distance and edge.delete_rule.upper() != "CASCADE"
            for edge in parents_of.get(table, ())
        )
        if has_non_cascade:
            plan.append((table, build_where(table)))
    return plan


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Purge soft-deleted Gym rows (Gym.isDeleted = True)."
    )
    parser.add_argument(
        "--execute",
        action="store_true",
        help="Execute deletions in a single transaction (default is dry-run).",
    )
    args = parser.parse_args()

    engine = sa.create_engine(_get_database_url(), pool_pre_ping=True)
    try:
        with engine.connect() as conn:
            gyms = conn.execute(
                sa.text(
                    'SELECT id, gymname, username, email, "deletedAt" '
                    'FROM "Gym" WHERE "isDeleted" = true '
                    'ORDER BY "deletedAt" NULLS LAST, id'
                )
            ).fetchall()

            if not gyms:
                print("No soft-deleted gyms (isDeleted = true) found.")
                return 0

            print(f"Found {len(gyms)} soft-deleted gym(s):")
            for g in gyms:
                print(
                    f"  - id={g.id} gymname={g.gymname!r} "
                    f"username={g.username!r} email={g.email!r} deletedAt={g.deletedAt}"
                )

            edges = _load_fk_edges(conn)
            deletion_plan = _plan_child_deletions(edges)

        gym_ids = [g.id for g in gyms]
        gym_bind = sa.bindparam("gym_ids", expanding=True)

        if not args.execute:
            print("\n[DRY-RUN] Inspecting dependent non-CASCADE child tables:")
            with engine.connect() as conn:
                for table, where_sql in deletion_plan:
                    count_stmt = sa.text(
                        f"SELECT count(*) FROM {_q(table)} WHERE {where_sql}"
                    ).bindparams(gym_bind)
                    cnt = conn.execute(count_stmt, {"gym_ids": gym_ids}).scalar_one()
                    print(f"  [DRY-RUN] Would delete {cnt} row(s) from {_q(table)}")
            print(f"  [DRY-RUN] Would delete {len(gym_ids)} row(s) from \"Gym\"")
            print("\nRe-run with --execute to permanently delete these rows in one transaction.")
            return 0

        print("\nExecuting purge in a single transaction:")
        with engine.begin() as conn:
            locked_rows = conn.execute(
                sa.text('SELECT id FROM "Gym" WHERE "isDeleted" = true FOR UPDATE')
            ).fetchall()
            locked_gym_ids = [row.id for row in locked_rows]
            if not locked_gym_ids:
                print("No soft-deleted gyms (isDeleted = true) remain to purge.")
                return 0

            for table, where_sql in deletion_plan:
                del_stmt = sa.text(
                    f"DELETE FROM {_q(table)} WHERE {where_sql}"
                ).bindparams(gym_bind)
                res = conn.execute(del_stmt, {"gym_ids": locked_gym_ids})
                print(f"  Deleted {res.rowcount} row(s) from {_q(table)}")

            gym_del = sa.text(
                'DELETE FROM "Gym" WHERE id IN :gym_ids AND "isDeleted" = true'
            ).bindparams(gym_bind)
            gym_res = conn.execute(gym_del, {"gym_ids": locked_gym_ids})
            print(f"  Deleted {gym_res.rowcount} row(s) from \"Gym\"")

        print("Purge complete.")
        return 0
    finally:
        engine.dispose()


if __name__ == "__main__":
    raise SystemExit(main())
