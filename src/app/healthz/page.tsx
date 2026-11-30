// Answers 200 with no header and no session (middleware lets /healthz through). scripts/build-and-swap.sh
// loads it and then the webpack chunk it names, to prove the NEW build is the one being served.
// Static, no data.
export default function Healthz() {
  return <p>ok</p>
}
