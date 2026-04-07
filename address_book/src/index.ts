import express, { Request, Response } from "express";
import { PublicKey } from "@solana/web3.js";
import bs58 from "bs58";
import nacl from "tweetnacl";

const app = express();
app.use(express.json());

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------
const TOKEN_PROGRAM_ID = new PublicKey(
  "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"
);
const ASSOCIATED_TOKEN_PROGRAM_ID = new PublicKey(
  "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL"
);

// ---------------------------------------------------------------------------
// In-memory storage
// ---------------------------------------------------------------------------
interface Contact {
  id: number;
  name: string;
  address: string;
  type: "wallet" | "pda";
  createdAt: string;
}

let nextId = 1;
const contacts: Contact[] = [];

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Validate that a string is a valid base58-encoded 32-byte Solana public key.
 * Returns the PublicKey if valid, null otherwise.
 */
function parsePublicKey(address: string): PublicKey | null {
  try {
    const pubkey = new PublicKey(address);
    // Ensure it decodes to exactly 32 bytes
    const bytes = bs58.decode(address);
    if (bytes.length !== 32) return null;
    return pubkey;
  } catch {
    return null;
  }
}

/**
 * Detect whether an address is a wallet (on-curve) or PDA (off-curve).
 */
function detectAddressType(pubkey: PublicKey): "wallet" | "pda" {
  try {
    return PublicKey.isOnCurve(pubkey.toBytes()) ? "wallet" : "pda";
  } catch {
    return "pda";
  }
}

// ---------------------------------------------------------------------------
// Contacts CRUD
// ---------------------------------------------------------------------------

// POST /api/contacts — Add a contact
app.post("/api/contacts", (req: Request, res: Response): void => {
  const { name, address } = req.body;

  if (!name || typeof name !== "string" || !address || typeof address !== "string") {
    res.status(400).json({ error: "Missing or invalid fields" });
    return;
  }

  const pubkey = parsePublicKey(address);
  if (!pubkey) {
    res.status(400).json({ error: "Invalid Solana address" });
    return;
  }

  // Check for duplicate address
  const existing = contacts.find((c) => c.address === address);
  if (existing) {
    res.status(409).json({ error: "Address already exists" });
    return;
  }

  const type = detectAddressType(pubkey);
  const contact: Contact = {
    id: nextId++,
    name,
    address,
    type,
    createdAt: new Date().toISOString(),
  };
  contacts.push(contact);

  res.status(201).json(contact);
});

// GET /api/contacts — List all contacts
app.get("/api/contacts", (req: Request, res: Response): void => {
  const typeFilter = req.query.type as string | undefined;

  let result = [...contacts];

  if (typeFilter === "wallet" || typeFilter === "pda") {
    result = result.filter((c) => c.type === typeFilter);
  }

  // Sort by id ascending (already in order, but be explicit)
  result.sort((a, b) => a.id - b.id);

  res.status(200).json(result);
});

// GET /api/contacts/:id — Get a contact by ID
app.get("/api/contacts/:id", (req: Request, res: Response): void => {
  const id = parseInt(req.params.id as string, 10);
  const contact = contacts.find((c) => c.id === id);

  if (!contact) {
    res.status(404).json({ error: "Contact not found" });
    return;
  }

  res.status(200).json(contact);
});

// PUT /api/contacts/:id — Update a contact's name
app.put("/api/contacts/:id", (req: Request, res: Response): void => {
  const id = parseInt(req.params.id as string, 10);
  const contact = contacts.find((c) => c.id === id);

  if (!contact) {
    res.status(404).json({ error: "Contact not found" });
    return;
  }

  const { name } = req.body;
  if (!name || typeof name !== "string") {
    res.status(400).json({ error: "Missing name" });
    return;
  }

  contact.name = name;
  res.status(200).json(contact);
});

// DELETE /api/contacts/:id — Delete a contact
app.delete("/api/contacts/:id", (req: Request, res: Response): void => {
  const id = parseInt(req.params.id as string, 10);
  const index = contacts.findIndex((c) => c.id === id);

  if (index === -1) {
    res.status(404).json({ error: "Contact not found" });
    return;
  }

  contacts.splice(index, 1);
  res.status(200).json({ message: "Contact deleted" });
});

// ---------------------------------------------------------------------------
// ATA Derivation
// ---------------------------------------------------------------------------

// POST /api/contacts/:id/derive-ata
app.post("/api/contacts/:id/derive-ata", (req: Request, res: Response): void => {
  const id = parseInt(req.params.id as string, 10);
  const contact = contacts.find((c) => c.id === id);

  if (!contact) {
    res.status(404).json({ error: "Contact not found" });
    return;
  }

  const { mintAddress } = req.body;
  if (!mintAddress || typeof mintAddress !== "string") {
    res.status(400).json({ error: "Invalid mint address" });
    return;
  }

  const mintPubkey = parsePublicKey(mintAddress);
  if (!mintPubkey) {
    res.status(400).json({ error: "Invalid mint address" });
    return;
  }

  const ownerPubkey = new PublicKey(contact.address);

  const [ata] = PublicKey.findProgramAddressSync(
    [
      ownerPubkey.toBuffer(),
      TOKEN_PROGRAM_ID.toBuffer(),
      mintPubkey.toBuffer(),
    ],
    ASSOCIATED_TOKEN_PROGRAM_ID
  );

  res.status(200).json({
    ata: ata.toBase58(),
    owner: contact.address,
    mint: mintAddress,
  });
});

// ---------------------------------------------------------------------------
// Signature Verification
// ---------------------------------------------------------------------------

// POST /api/verify-ownership
app.post("/api/verify-ownership", (req: Request, res: Response): void => {
  const { address, message, signature } = req.body;

  if (
    !address ||
    typeof address !== "string" ||
    !message ||
    typeof message !== "string" ||
    !signature ||
    typeof signature !== "string"
  ) {
    res.status(400).json({ error: "Missing fields" });
    return;
  }

  // Validate address
  const pubkey = parsePublicKey(address);
  if (!pubkey) {
    res.status(400).json({ error: "Invalid address" });
    return;
  }

  // Decode signature from base58
  let sigBytes: Uint8Array;
  try {
    sigBytes = bs58.decode(signature);
  } catch {
    res.status(400).json({ error: "Invalid signature" });
    return;
  }

  // Verify using nacl
  const messageBytes = new TextEncoder().encode(message);
  const publicKeyBytes = pubkey.toBytes();

  try {
    const valid = nacl.sign.detached.verify(messageBytes, sigBytes, publicKeyBytes);
    res.status(200).json({ valid });
  } catch {
    res.status(200).json({ valid: false });
  }
});

// ---------------------------------------------------------------------------
// PDA Derivation
// ---------------------------------------------------------------------------

// POST /api/derive-pda
app.post("/api/derive-pda", (req: Request, res: Response): void => {
  const { programId, seeds } = req.body;

  if (!programId || typeof programId !== "string") {
    res.status(400).json({ error: "Invalid programId" });
    return;
  }

  if (!seeds || !Array.isArray(seeds) || seeds.length === 0) {
    res.status(400).json({ error: "Missing seeds" });
    return;
  }

  const programPubkey = parsePublicKey(programId);
  if (!programPubkey) {
    res.status(400).json({ error: "Invalid programId" });
    return;
  }

  // Convert seeds to buffers; each seed is a UTF-8 string and must not exceed 32 bytes
  const seedBuffers: Buffer[] = [];
  for (const seed of seeds) {
    if (typeof seed !== "string") {
      res.status(400).json({ error: "Invalid seed" });
      return;
    }
    const seedBuffer = Buffer.from(seed, "utf-8");
    if (seedBuffer.length > 32) {
      res.status(400).json({ error: `Seed exceeds 32 bytes: "${seed}"` });
      return;
    }
    seedBuffers.push(seedBuffer);
  }

  try {
    const [pda, bump] = PublicKey.findProgramAddressSync(seedBuffers, programPubkey);
    res.status(200).json({ pda: pda.toBase58(), bump });
  } catch {
    res.status(400).json({ error: "Failed to derive PDA" });
  }
});

// ---------------------------------------------------------------------------
// Start Server
// ---------------------------------------------------------------------------
const PORT = 3000;
app.listen(PORT, () => {
  console.log(`Solana Address Book API running on http://localhost:${PORT}`);
});

export default app;
