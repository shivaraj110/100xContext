import express, { Request, Response } from "express";
import { PublicKey } from "@solana/web3.js";
import bs58 from "bs58";
import nacl from "tweetnacl";
import crypto from "crypto";

const app = express();
app.use(express.json());

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------
const PROGRAM_ID = new PublicKey("11111111111111111111111111111111");

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------
interface Vault {
  id: number;
  label: string;
  address: string;
  threshold: number;
  bump: number;
  signers: string[];
  createdAt: string;
  dataStore: Record<string, string>;
}

interface Signature {
  signer: string;
  createdAt: string;
}

interface Proposal {
  id: number;
  vaultId: number;
  proposer: string;
  action: string;
  params: Record<string, unknown>;
  status: "pending" | "executed" | "cancelled";
  signatures: Signature[];
  createdAt: string;
  executedAt?: string;
}

// ---------------------------------------------------------------------------
// In-memory storage
// ---------------------------------------------------------------------------
let nextVaultId = 1;
let nextProposalId = 1;
const vaults: Vault[] = [];
const proposals: Proposal[] = [];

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

function deriveVaultPda(sortedSigners: string[]): [PublicKey, number] {
  const sha256Hash = crypto
    .createHash("sha256")
    .update(sortedSigners.join(":"))
    .digest();
  return PublicKey.findProgramAddressSync(
    [Buffer.from("vault"), sha256Hash],
    PROGRAM_ID
  );
}

function findVault(vaultId: number): Vault | undefined {
  return vaults.find((v) => v.id === vaultId);
}

function findProposal(proposalId: number, vaultId: number): Proposal | undefined {
  return proposals.find((p) => p.id === proposalId && p.vaultId === vaultId);
}

function verifySignature(
  message: string,
  signature: string,
  publicKey: PublicKey
): boolean {
  try {
    const sigBytes = bs58.decode(signature);
    const messageBytes = new TextEncoder().encode(message);
    return nacl.sign.detached.verify(messageBytes, sigBytes, publicKey.toBytes());
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Vault Management
// ---------------------------------------------------------------------------

// POST /api/vault/create
app.post("/api/vault/create", (req: Request, res: Response): void => {
  const { signers, threshold, label } = req.body;

  // Validate label
  if (!label || typeof label !== "string" || label.trim() === "") {
    res.status(400).json({ error: "Invalid label" });
    return;
  }

  // Validate signers
  if (!signers || !Array.isArray(signers) || signers.length < 2) {
    res.status(400).json({ error: "At least 2 signers required" });
    return;
  }

  // Validate threshold
  if (
    threshold === undefined ||
    typeof threshold !== "number" ||
    !Number.isInteger(threshold) ||
    threshold < 1 ||
    threshold > signers.length
  ) {
    res.status(400).json({ error: "Invalid threshold" });
    return;
  }

  // Validate each signer
  const signerSet = new Set<string>();
  for (const signer of signers) {
    if (typeof signer !== "string") {
      res.status(400).json({ error: "Invalid signer" });
      return;
    }
    const pk = parsePublicKey(signer);
    if (!pk) {
      res.status(400).json({ error: `Invalid signer: ${signer}` });
      return;
    }
    if (signerSet.has(signer)) {
      res.status(400).json({ error: "Duplicate signer" });
      return;
    }
    signerSet.add(signer);
  }

  // Sort signers for deterministic PDA
  const sortedSigners = [...signers].sort();

  // Derive vault PDA
  const [pda, bump] = deriveVaultPda(sortedSigners);
  const address = pda.toBase58();

  // Check for duplicate vault (same signer set → same PDA)
  const existing = vaults.find((v) => v.address === address);
  if (existing) {
    res.status(409).json({ error: "Vault with same signer set already exists" });
    return;
  }

  const vault: Vault = {
    id: nextVaultId++,
    label,
    address,
    threshold,
    bump,
    signers: sortedSigners,
    createdAt: new Date().toISOString(),
    dataStore: {},
  };
  vaults.push(vault);

  res.status(201).json({
    id: vault.id,
    label: vault.label,
    address: vault.address,
    threshold: vault.threshold,
    bump: vault.bump,
    signers: vault.signers,
    createdAt: vault.createdAt,
  });
});

// GET /api/vault/:vaultId
app.get("/api/vault/:vaultId", (req: Request, res: Response): void => {
  const vaultId = parseInt(req.params.vaultId as string, 10);
  const vault = findVault(vaultId);

  if (!vault) {
    res.status(404).json({ error: "Vault not found" });
    return;
  }

  const proposalCount = proposals.filter((p) => p.vaultId === vault.id).length;

  res.status(200).json({
    id: vault.id,
    label: vault.label,
    address: vault.address,
    threshold: vault.threshold,
    bump: vault.bump,
    signers: vault.signers,
    proposalCount,
    createdAt: vault.createdAt,
  });
});

// ---------------------------------------------------------------------------
// Proposals
// ---------------------------------------------------------------------------

// POST /api/vault/:vaultId/propose
app.post("/api/vault/:vaultId/propose", (req: Request, res: Response): void => {
  const vaultId = parseInt(req.params.vaultId as string, 10);
  const vault = findVault(vaultId);

  if (!vault) {
    res.status(404).json({ error: "Vault not found" });
    return;
  }

  const { proposer, action, params } = req.body;

  if (!proposer || typeof proposer !== "string") {
    res.status(400).json({ error: "Missing proposer" });
    return;
  }

  if (!action || typeof action !== "string") {
    res.status(400).json({ error: "Missing action" });
    return;
  }

  // Verify proposer is a signer
  if (!vault.signers.includes(proposer)) {
    res.status(403).json({ error: "Not a vault signer" });
    return;
  }

  // Validate action and params
  if (!params || typeof params !== "object") {
    res.status(400).json({ error: "Missing params" });
    return;
  }

  switch (action) {
    case "transfer": {
      const { to, amount } = params as { to?: string; amount?: number };
      if (!to || typeof to !== "string") {
        res.status(400).json({ error: "Missing 'to' in params" });
        return;
      }
      const toPk = parsePublicKey(to);
      if (!toPk) {
        res.status(400).json({ error: "Invalid 'to' address" });
        return;
      }
      if (amount === undefined || typeof amount !== "number" || amount <= 0) {
        res.status(400).json({ error: "Invalid amount" });
        return;
      }
      break;
    }
    case "set_data": {
      const { key, value } = params as { key?: string; value?: string };
      if (!key || typeof key !== "string" || key.trim() === "") {
        res.status(400).json({ error: "Invalid key" });
        return;
      }
      if (!value || typeof value !== "string" || value.trim() === "") {
        res.status(400).json({ error: "Invalid value" });
        return;
      }
      break;
    }
    case "memo": {
      const { content } = params as { content?: string };
      if (!content || typeof content !== "string" || content.trim() === "") {
        res.status(400).json({ error: "Invalid content" });
        return;
      }
      break;
    }
    default:
      res.status(400).json({ error: "Invalid action" });
      return;
  }

  const proposal: Proposal = {
    id: nextProposalId++,
    vaultId: vault.id,
    proposer,
    action,
    params,
    status: "pending",
    signatures: [],
    createdAt: new Date().toISOString(),
  };
  proposals.push(proposal);

  res.status(201).json({
    id: proposal.id,
    vaultId: proposal.vaultId,
    proposer: proposal.proposer,
    action: proposal.action,
    params: proposal.params,
    status: proposal.status,
    signatures: proposal.signatures,
    createdAt: proposal.createdAt,
  });
});

// POST /api/vault/:vaultId/proposals/:proposalId/approve
app.post(
  "/api/vault/:vaultId/proposals/:proposalId/approve",
  (req: Request, res: Response): void => {
    const vaultId = parseInt(req.params.vaultId as string, 10);
    const proposalId = parseInt(req.params.proposalId as string, 10);

    const vault = findVault(vaultId);
    if (!vault) {
      res.status(404).json({ error: "Vault not found" });
      return;
    }

    const proposal = findProposal(proposalId, vaultId);
    if (!proposal) {
      res.status(404).json({ error: "Proposal not found" });
      return;
    }

    if (proposal.status === "executed") {
      res.status(409).json({ error: "Proposal already executed" });
      return;
    }

    if (proposal.status === "cancelled") {
      res.status(409).json({ error: "Proposal already cancelled" });
      return;
    }

    const { signer, signature } = req.body;

    if (!signer || typeof signer !== "string" || !signature || typeof signature !== "string") {
      res.status(400).json({ error: "Missing fields" });
      return;
    }

    // Verify signer is a vault signer
    if (!vault.signers.includes(signer)) {
      res.status(403).json({ error: "Not a vault signer" });
      return;
    }

    // Check already signed
    if (proposal.signatures.some((s) => s.signer === signer)) {
      res.status(409).json({ error: "Already signed" });
      return;
    }

    // Verify ed25519 signature
    const signerPk = parsePublicKey(signer);
    if (!signerPk) {
      res.status(400).json({ error: "Invalid signer" });
      return;
    }

    const message = `approve:${proposalId}`;
    if (!verifySignature(message, signature, signerPk)) {
      res.status(400).json({ error: "Invalid signature" });
      return;
    }

    // Add signature
    proposal.signatures.push({
      signer,
      createdAt: new Date().toISOString(),
    });

    // Check if threshold reached → auto-execute
    if (proposal.signatures.length >= vault.threshold) {
      proposal.status = "executed";
      proposal.executedAt = new Date().toISOString();

      // Execute action
      if (proposal.action === "set_data") {
        const { key, value } = proposal.params as { key: string; value: string };
        vault.dataStore[key] = value;
      }
      // "transfer" and "memo" are simulated — no actual side effects
    }

    const response: Record<string, unknown> = {
      id: proposal.id,
      vaultId: proposal.vaultId,
      proposer: proposal.proposer,
      action: proposal.action,
      params: proposal.params,
      status: proposal.status,
      signatures: proposal.signatures,
    };
    if (proposal.executedAt) {
      response.executedAt = proposal.executedAt;
    }

    res.status(200).json(response);
  }
);

// GET /api/vault/:vaultId/proposals
app.get("/api/vault/:vaultId/proposals", (req: Request, res: Response): void => {
  const vaultId = parseInt(req.params.vaultId as string, 10);
  const vault = findVault(vaultId);

  if (!vault) {
    res.status(404).json({ error: "Vault not found" });
    return;
  }

  const statusFilter = req.query.status as string | undefined;
  let results = proposals.filter((p) => p.vaultId === vaultId);

  if (statusFilter === "pending" || statusFilter === "executed" || statusFilter === "cancelled") {
    results = results.filter((p) => p.status === statusFilter);
  }

  res.status(200).json(results);
});

// GET /api/vault/:vaultId/proposals/:proposalId
app.get(
  "/api/vault/:vaultId/proposals/:proposalId",
  (req: Request, res: Response): void => {
    const vaultId = parseInt(req.params.vaultId as string, 10);
    const proposalId = parseInt(req.params.proposalId as string, 10);

    const vault = findVault(vaultId);
    if (!vault) {
      res.status(404).json({ error: "Vault not found" });
      return;
    }

    const proposal = findProposal(proposalId, vaultId);
    if (!proposal) {
      res.status(404).json({ error: "Proposal not found" });
      return;
    }

    res.status(200).json(proposal);
  }
);

// ---------------------------------------------------------------------------
// Cancellation
// ---------------------------------------------------------------------------

// POST /api/vault/:vaultId/proposals/:proposalId/cancel
app.post(
  "/api/vault/:vaultId/proposals/:proposalId/cancel",
  (req: Request, res: Response): void => {
    const vaultId = parseInt(req.params.vaultId as string, 10);
    const proposalId = parseInt(req.params.proposalId as string, 10);

    const vault = findVault(vaultId);
    if (!vault) {
      res.status(404).json({ error: "Vault not found" });
      return;
    }

    const proposal = findProposal(proposalId, vaultId);
    if (!proposal) {
      res.status(404).json({ error: "Proposal not found" });
      return;
    }

    if (proposal.status === "executed") {
      res.status(409).json({ error: "Proposal already executed" });
      return;
    }

    if (proposal.status === "cancelled") {
      res.status(409).json({ error: "Proposal already cancelled" });
      return;
    }

    const { signer, signature } = req.body;

    if (!signer || typeof signer !== "string" || !signature || typeof signature !== "string") {
      res.status(400).json({ error: "Missing fields" });
      return;
    }

    // Only the original proposer can cancel
    if (signer !== proposal.proposer) {
      res.status(403).json({ error: "Only the proposer can cancel" });
      return;
    }

    // Verify ed25519 signature
    const signerPk = parsePublicKey(signer);
    if (!signerPk) {
      res.status(400).json({ error: "Invalid signer" });
      return;
    }

    const message = `cancel:${proposalId}`;
    if (!verifySignature(message, signature, signerPk)) {
      res.status(400).json({ error: "Invalid signature" });
      return;
    }

    proposal.status = "cancelled";

    res.status(200).json(proposal);
  }
);

// ---------------------------------------------------------------------------
// Data Store
// ---------------------------------------------------------------------------

// GET /api/vault/:vaultId/data
app.get("/api/vault/:vaultId/data", (req: Request, res: Response): void => {
  const vaultId = parseInt(req.params.vaultId as string, 10);
  const vault = findVault(vaultId);

  if (!vault) {
    res.status(404).json({ error: "Vault not found" });
    return;
  }

  res.status(200).json({ data: vault.dataStore });
});

// ---------------------------------------------------------------------------
// Start Server
// ---------------------------------------------------------------------------
const PORT = 3000;
app.listen(PORT, () => {
  console.log(`Multi-Sig Vault API running on http://localhost:${PORT}`);
});

export default app;
