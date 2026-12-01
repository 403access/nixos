"""Load sqlite-vec for every Datasette connection.

The index snapshot may contain the ``chunk_vectors`` vec0 table (the explorer
tries to omit it, but dropping a large virtual table is not always possible
while it is being snapshotted).  Without this hook Datasette refuses to open
such a database with ``no such module: vec0``.  Loading the extension makes the
snapshot openable either way; the vector BLOBs are still not useful in a SQL
browser, but the chunk and metadata tables are.
"""

from datasette import hookimpl
import sqlite_vec


@hookimpl
def prepare_connection(conn, database):
    conn.enable_load_extension(True)
    sqlite_vec.load(conn)
    conn.enable_load_extension(False)
