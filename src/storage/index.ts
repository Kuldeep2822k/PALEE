/**
 * Storage Subsystem - Public API
 *
 * @remarks
 * Bundles the core persistence capabilities of PALEE:
 * - **Vault Traversal & Loading**: `walkVault`, `loadTopics`, `loadTopicMetadata`,
 *   `loadSelectedTopic` (the guarded single-note read a command uses after
 *   resolving a note from metadata)
 * - **YAML CST & Markdown Frontmatter**: `parseFrontmatter`, `updateFrontmatter`, `computeFingerprint`
 * - **Cross-Process File Locking**: `Lock`
 * - **Atomic OCC Writes**: `atomicWrite`, `isConflictError`, `isContainmentError`
 * - **Unsettled Horizon Cache**: `FileCache`, `UNSETTLED_HORIZON`
 * - **Session & Memory Persistence**: `writeSessionNote`, `updateHotMemory`, `regenerateIndex`, `rebuildHotAndIndex`, `recoverDraft`, etc.
 * - **Pattern & Roadmap Parsers**: `matchesPattern`, `matchesTags`, `parseRoadmapContent`
 */

import { walkVault, ensureVaultDirectory, relativeVaultPath } from './vault-walker';
import { parseFrontmatter, updateFrontmatter, computeFingerprint } from './frontmatter';
import { scanNotes } from './scanner';
import type { ScanNotesOptions } from './scanner';
import { Lock } from './lock';
import { atomicWrite, isConflictError } from './atomic-write';
import { isContainmentError } from './containment';
import { FileCache, UNSETTLED_HORIZON } from './cache';
import {
  generateSessionId,
  isValidSessionId,
  generateDraftId,
  truncateWords,
  countWords,
  formatDateOnly,
  readHotMemory,
  captureHotMemoryExpectation,
  resolveActiveTopic,
  writeSessionNote,
  updateHotMemory,
  resetHotMemory,
  regenerateIndex,
  rebuildHotAndIndex,
  deriveHotState,
  readActiveSession,
  captureActiveSessionState,
  writeActiveSession,
  clearActiveSession,
  writeDraftCheckpoint,
  getDrafts,
  getTopicDrafts,
  getConsumedDraftPaths,
  getRecordedDraftCheckpoints,
  hasCompletedSession,
  deleteTopicDrafts,
  deleteSessionNote,
  recoverDraft,
  formatCheckpointMarker,
  MAX_HOT_WORDS,
} from './memory';
import {
  parseRoadmapContent,
  type ParsedRoadmapResult,
  type WikilinkRoadmapSection,
} from './roadmap-parser';
import { matchesPattern, matchesTags, extractTags, validatePattern } from './pattern-matcher';
import { resolveNoteTitle } from './note-title';
import { resolveWikilinkRoadmap } from './wikilink';
import { discoverTocFiles, deriveTocEnumeration, type TocEnumeration, type TocSkippedLink } from './toc';
import { loadTopics, loadTopicMetadata, loadSelectedTopic, getTopicCache, type LoadedTopic, type LoadTopicsOptions, type TopicMetadata, type LoadTopicMetadataOptions } from './loader';
import {
  loadSessions,
  readSessionIndex,
  type LoadedSession,
  type SessionIndexRead,
  type MemoryReadError,
} from './sessions';
import type { DerivedHotState, HotMemoryRead, HotMemoryReadState, RebuildHotAndIndexOptions } from './memory';

export {
  // Vault operations
  walkVault,
  ensureVaultDirectory,
  relativeVaultPath,
  loadTopics,
  loadTopicMetadata,
  loadSelectedTopic,
  getTopicCache,
  scanNotes,

  // Memory subsystem reads (session notes, index, hot memory)
  loadSessions,
  readSessionIndex,

  // Pattern and Tag Matching
  matchesPattern,
  matchesTags,
  extractTags,
  validatePattern,

  // Roadmap operations
  parseRoadmapContent,
  resolveWikilinkRoadmap,

  // TOC-tier discovery (PAL-205-C): reading the repo's own enumeration
  discoverTocFiles,
  deriveTocEnumeration,

  // Frontmatter operations
  parseFrontmatter,
  updateFrontmatter,
  computeFingerprint,
  resolveNoteTitle,

  // Locking
  Lock,

  // Atomic writes
  atomicWrite,
  isConflictError,
  isContainmentError,

  // Caching
  FileCache,
  UNSETTLED_HORIZON,

  // Memory & Session Storage
  generateSessionId,
  isValidSessionId,
  generateDraftId,
  truncateWords,
  countWords,
  formatDateOnly,
  readHotMemory,
  captureHotMemoryExpectation,
  resolveActiveTopic,
  writeSessionNote,
  updateHotMemory,
  resetHotMemory,
  regenerateIndex,
  rebuildHotAndIndex,
  deriveHotState,
  readActiveSession,
  captureActiveSessionState,
  writeActiveSession,
  clearActiveSession,
  writeDraftCheckpoint,
  getDrafts,
  getTopicDrafts,
  getConsumedDraftPaths,
  getRecordedDraftCheckpoints,
  hasCompletedSession,
  deleteTopicDrafts,
  deleteSessionNote,
  recoverDraft,
  formatCheckpointMarker,
  MAX_HOT_WORDS,
};

export type { ParsedRoadmapResult, WikilinkRoadmapSection, LoadedTopic, LoadTopicsOptions, TopicMetadata, LoadTopicMetadataOptions, HotMemoryRead, HotMemoryReadState, DerivedHotState, RebuildHotAndIndexOptions, ScanNotesOptions, LoadedSession, SessionIndexRead, MemoryReadError, TocEnumeration, TocSkippedLink };


