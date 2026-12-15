node -e '
const url = "https://d2d3-cached-api.d2d3.workers.dev/api/records/live";
Promise.all(
  Array.from({ length: 2000 }, async (_, i) => {
    const t0 = Date.now();
    const res = await fetch(url);
    const json = await res.json();
    return { i, status: res.status, ms: Date.now() - t0, source: json.source, mode: json.mode };
  })
).then((results) => {
  console.table(results.slice(0, 10));
  const counts = results.reduce((acc, r) => ((acc[r.status] = (acc[r.status] || 0) + 1), acc), {});
  console.log("Status counts:", counts);
});
'
