export interface SettlementDiscrepancy {
  id: string;
  code: string;
  delta: string;
  receivedAt: string;
}

export function SettlementDiscrepancyTable({ rows }: {
  rows: (SettlementDiscrepancy & { memo: string; asset: string })[];
}) {
  return (
    <section>
      <h2 className="text-xl font-semibold">Settlement discrepancies</h2>
      {rows.length === 0 ? <p>No discrepancies.</p> : (
        <table className="w-full text-left">
          <thead><tr><th>Memo</th><th>Classification</th><th>Delta</th><th>Received</th></tr></thead>
          <tbody>{rows.map((row) => (
            <tr key={row.id}>
              <td>{row.memo}</td><td>{row.code.replaceAll('_', ' ')}</td>
              <td>{row.delta} {row.asset}</td><td>{new Date(row.receivedAt).toLocaleString()}</td>
            </tr>
          ))}</tbody>
        </table>
      )}
    </section>
  );
}
