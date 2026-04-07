import express, { Request, Response } from "express";
import { PublicKey } from "@solana/web3.js";
import bs58 from "bs58";
import nacl from "tweetnacl";

const app = express();
app.use(express.json());

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------
interface Registration {
  id: number;
  name: string;
  parentName: string | null;
  parentPda: string | null;
  programId: string;
  pda: string;
  owner: string;
  bump: number;
  createdAt: string;
}

// ---------------------------------------------------------------------------
// In-memory storage
// ---------------------------------------------------------------------------
let nextId = 1;
const registrations: Registration[] = [];

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function parsePublicKey(address: string): PublicKey | null {
  try {
    const bytes = bs58.decode(address);
    if (bytes.length !== 32) return null;
    return new PublicKey(address);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

// POST /api/registry/register — Register a top-level name
app.post("/api/registry/register", (req: Request, res: Response): void => {
  const { name, programId, owner } = req.body;

  if (!name || typeof name !== "string" || !programId || typeof programId !== "string" || !owner || typeof owner !== "string") {
    res.status(400).json({ error: "Missing or invalid fields" });
    return;
  }

  if (name.trim() === "") {
    res.status(400).json({ error: "Name cannot be empty" });
    return;
  }

  const programPubkey = parsePublicKey(programId);
  if (!programPubkey) {
    res.status(400).json({ error: "Invalid programId" });
    return;
  }

  const ownerPubkey = parsePublicKey(owner);
  if (!ownerPubkey) {
    res.status(400).json({ error: "Invalid owner" });
    return;
  }

  // Check for duplicate: same name + programId (top-level only)
  const existing = registrations.find(
    (r) => r.name === name && r.programId === programId && r.parentPda === null
  );
  if (existing) {
    res.status(409).json({ error: "Name already registered" });
    return;
  }

  // Derive PDA
  const [pda, bump] = PublicKey.findProgramAddressSync(
    [Buffer.from("name"), Buffer.from(name)],
    programPubkey
  );

  const registration: Registration = {
    id: nextId++,
    name,
    parentName: null,
    parentPda: null,
    programId,
    pda: pda.toBase58(),
    owner,
    bump,
    createdAt: new Date().toISOString(),
  };
  registrations.push(registration);

  res.status(201).json({
    id: registration.id,
    name: registration.name,
    programId: registration.programId,
    pda: registration.pda,
    owner: registration.owner,
    bump: registration.bump,
    createdAt: registration.createdAt,
  });
});

// ---------------------------------------------------------------------------
// Resolve
// ---------------------------------------------------------------------------

// GET /api/registry/resolve/:programId/:name — Resolve name to PDA
app.get("/api/registry/resolve/:programId/:name", (req: Request, res: Response): void => {
  const programId = req.params.programId as string;
  const name = req.params.name as string;

  const registration = registrations.find(
    (r) => r.name === name && r.programId === programId && r.parentPda === null
  );

  if (!registration) {
    res.status(404).json({ error: "Name not found" });
    return;
  }

  res.status(200).json({
    id: registration.id,
    name: registration.name,
    programId: registration.programId,
    pda: registration.pda,
    owner: registration.owner,
    bump: registration.bump,
    createdAt: registration.createdAt,
  });
});

// ---------------------------------------------------------------------------
// Sub-names
// ---------------------------------------------------------------------------

// POST /api/registry/sub/register — Register a sub-name under an existing parent
app.post("/api/registry/sub/register", (req: Request, res: Response): void => {
  const { parentName, subName, programId, owner } = req.body;

  if (
    !parentName || typeof parentName !== "string" ||
    !subName || typeof subName !== "string" ||
    !programId || typeof programId !== "string" ||
    !owner || typeof owner !== "string"
  ) {
    res.status(400).json({ error: "Missing or invalid fields" });
    return;
  }

  if (subName.trim() === "") {
    res.status(400).json({ error: "Sub-name cannot be empty" });
    return;
  }

  const programPubkey = parsePublicKey(programId);
  if (!programPubkey) {
    res.status(400).json({ error: "Invalid programId" });
    return;
  }

  const ownerPubkey = parsePublicKey(owner);
  if (!ownerPubkey) {
    res.status(400).json({ error: "Invalid owner" });
    return;
  }

  // Look up parent (top-level only)
  const parent = registrations.find(
    (r) => r.name === parentName && r.programId === programId && r.parentPda === null
  );
  if (!parent) {
    res.status(404).json({ error: "Parent name not found" });
    return;
  }

  // Check for duplicate sub-name under the same parent
  const existingSub = registrations.find(
    (r) => r.name === subName && r.parentPda === parent.pda && r.programId === programId
  );
  if (existingSub) {
    res.status(409).json({ error: "Sub-name already exists" });
    return;
  }

  // Derive PDA for sub-name
  const parentPdaPubkey = new PublicKey(parent.pda);
  const [pda, bump] = PublicKey.findProgramAddressSync(
    [Buffer.from("sub"), parentPdaPubkey.toBuffer(), Buffer.from(subName)],
    programPubkey
  );

  const registration: Registration = {
    id: nextId++,
    name: subName,
    parentName: parentName,
    parentPda: parent.pda,
    programId,
    pda: pda.toBase58(),
    owner,
    bump,
    createdAt: new Date().toISOString(),
  };
  registrations.push(registration);

  res.status(201).json({
    id: registration.id,
    name: registration.name,
    parentName: registration.parentName,
    parentPda: registration.parentPda,
    programId: registration.programId,
    pda: registration.pda,
    owner: registration.owner,
    bump: registration.bump,
    createdAt: registration.createdAt,
  });
});

// GET /api/registry/sub/resolve/:programId/:parentName/:subName — Resolve sub-name
app.get("/api/registry/sub/resolve/:programId/:parentName/:subName", (req: Request, res: Response): void => {
  const programId = req.params.programId as string;
  const parentName = req.params.parentName as string;
  const subName = req.params.subName as string;

  // Find the parent first to get its PDA
  const parent = registrations.find(
    (r) => r.name === parentName && r.programId === programId && r.parentPda === null
  );

  if (!parent) {
    res.status(404).json({ error: "Name not found" });
    return;
  }

  const sub = registrations.find(
    (r) => r.name === subName && r.parentPda === parent.pda && r.programId === programId
  );

  if (!sub) {
    res.status(404).json({ error: "Name not found" });
    return;
  }

  res.status(200).json({
    id: sub.id,
    name: sub.name,
    parentName: sub.parentName,
    parentPda: sub.parentPda,
    programId: sub.programId,
    pda: sub.pda,
    owner: sub.owner,
    bump: sub.bump,
    createdAt: sub.createdAt,
  });
});

// ---------------------------------------------------------------------------
// Transfer Ownership
// ---------------------------------------------------------------------------

// POST /api/registry/transfer — Transfer name ownership
app.post("/api/registry/transfer", (req: Request, res: Response): void => {
  const { programId, name, newOwner, signature, message } = req.body;

  if (
    !programId || typeof programId !== "string" ||
    !name || typeof name !== "string" ||
    !newOwner || typeof newOwner !== "string" ||
    !signature || typeof signature !== "string" ||
    !message || typeof message !== "string"
  ) {
    res.status(400).json({ error: "Missing or invalid fields" });
    return;
  }

  const newOwnerPubkey = parsePublicKey(newOwner);
  if (!newOwnerPubkey) {
    res.status(400).json({ error: "Invalid newOwner" });
    return;
  }

  // Find the registration (top-level only)
  const registration = registrations.find(
    (r) => r.name === name && r.programId === programId && r.parentPda === null
  );
  if (!registration) {
    res.status(404).json({ error: "Name not found" });
    return;
  }

  // Verify message format
  const expectedMessage = `transfer:${name}:to:${newOwner}`;
  if (message !== expectedMessage) {
    res.status(400).json({ error: "Message doesn't match expected format" });
    return;
  }

  // Verify signature against current owner
  const currentOwnerPubkey = parsePublicKey(registration.owner);
  if (!currentOwnerPubkey) {
    res.status(400).json({ error: "Invalid current owner" });
    return;
  }

  let sigBytes: Uint8Array;
  try {
    sigBytes = bs58.decode(signature);
  } catch {
    res.status(403).json({ error: "Invalid signature" });
    return;
  }

  const messageBytes = new TextEncoder().encode(message);
  const ownerBytes = currentOwnerPubkey.toBytes();

  let valid: boolean;
  try {
    valid = nacl.sign.detached.verify(messageBytes, sigBytes, ownerBytes);
  } catch {
    valid = false;
  }

  if (!valid) {
    res.status(403).json({ error: "Invalid signature" });
    return;
  }

  // Update ownership
  registration.owner = newOwner;

  res.status(200).json({
    id: registration.id,
    name: registration.name,
    programId: registration.programId,
    pda: registration.pda,
    owner: registration.owner,
    bump: registration.bump,
    createdAt: registration.createdAt,
  });
});

// ---------------------------------------------------------------------------
// Verify PDA
// ---------------------------------------------------------------------------

// POST /api/registry/verify — Verify a PDA derivation
app.post("/api/registry/verify", (req: Request, res: Response): void => {
  const { address, programId, seeds } = req.body;

  if (
    !address || typeof address !== "string" ||
    !programId || typeof programId !== "string" ||
    !seeds || !Array.isArray(seeds)
  ) {
    res.status(400).json({ error: "Missing or invalid fields" });
    return;
  }

  const addressPubkey = parsePublicKey(address);
  if (!addressPubkey) {
    res.status(400).json({ error: "Invalid address" });
    return;
  }

  const programPubkey = parsePublicKey(programId);
  if (!programPubkey) {
    res.status(400).json({ error: "Invalid programId" });
    return;
  }

  // Convert seeds to buffers
  const seedBuffers: Buffer[] = [];
  for (const seed of seeds) {
    if (typeof seed !== "string") {
      res.status(400).json({ error: "Invalid seed" });
      return;
    }
    seedBuffers.push(Buffer.from(seed, "utf-8"));
  }

  try {
    const [expectedPda, bump] = PublicKey.findProgramAddressSync(seedBuffers, programPubkey);
    const valid = expectedPda.toBase58() === address;

    res.status(200).json({
      valid,
      expectedPda: expectedPda.toBase58(),
      bump,
    });
  } catch {
    res.status(400).json({ error: "Failed to derive PDA" });
  }
});

// ---------------------------------------------------------------------------
// List
// ---------------------------------------------------------------------------

// GET /api/registry/list/:programId — List all top-level names for a program
app.get("/api/registry/list/:programId", (req: Request, res: Response): void => {
  const programId = req.params.programId as string;
  const ownerFilter = req.query.owner as string | undefined;

  let results = registrations.filter(
    (r) => r.programId === programId && r.parentPda === null
  );

  if (ownerFilter) {
    results = results.filter((r) => r.owner === ownerFilter);
  }

  res.status(200).json(results);
});

// GET /api/registry/list/:programId/:name/subs — List sub-names of a parent
app.get("/api/registry/list/:programId/:name/subs", (req: Request, res: Response): void => {
  const programId = req.params.programId as string;
  const name = req.params.name as string;

  // Find the parent
  const parent = registrations.find(
    (r) => r.name === name && r.programId === programId && r.parentPda === null
  );

  if (!parent) {
    res.status(404).json({ error: "Parent name not found" });
    return;
  }

  const subs = registrations.filter(
    (r) => r.parentPda === parent.pda && r.programId === programId
  );

  res.status(200).json(subs);
});

// ---------------------------------------------------------------------------
// Start Server
// ---------------------------------------------------------------------------
const PORT = 3000;
app.listen(PORT, () => {
  console.log(`PDA Name Registry API running on http://localhost:${PORT}`);
});

export default app;
