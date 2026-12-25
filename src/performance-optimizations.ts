/* eslint-disable unicorn/filename-case, max-classes-per-file -- optimization utilities class collection -- existing public name; rename deferred */
/**
 * Performance Optimizations for DepSweep
 *
 * This module contains optimized algorithms, caching strategies, and memory management
 * to improve the overall performance and efficiency of the dependency analysis.
 */

import type { Stats } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
// eslint-disable-next-line unicorn/import-style -- namespace import for path is intentional
import { join } from 'node:path';

import { LRUCache } from 'lru-cache';

import { getSearchText } from './helpers.js';

// Enhanced caching with TTL and size limits
// eslint-disable-next-line @typescript-eslint/no-empty-object-type -- cache stores any non-nullish value
export class OptimizedCache<T extends {}> {
  private cache: LRUCache<string, T>;
  private hitCount = 0;
  private missCount = 0;

  constructor(maxSize = 1000, ttl = 300_000) {
    // 5 minutes TTL
    this.cache = new LRUCache<string, T>({
      allowStale: false,
      max: maxSize,
      ttl,
      updateAgeOnGet: true,
    });
  }

  public get(key: string): T | undefined {
    const value = this.cache.get(key);
    if (value !== undefined) {
      this.hitCount++;
      return value;
    }
    this.missCount++;
    return undefined;
  }

  public set(key: string, value: T): void {
    this.cache.set(key, value);
  }

  public has(key: string): boolean {
    return this.cache.has(key);
  }

  public clear(): void {
    this.cache.clear();
  }

  public getStats(): {
    hitCount: number;
    hitRate: number;
    missCount: number;
    size: number;
  } {
    const total = this.hitCount + this.missCount;
    return {
      hitCount: this.hitCount,
      hitRate: total > 0 ? this.hitCount / total : 0,
      missCount: this.missCount,
      size: this.cache.size,
    };
  }
}

// Optimized file reading with intelligent batching
export class OptimizedFileReader {
  public static getInstance(): OptimizedFileReader {
    if (OptimizedFileReader.instance === undefined) {
      OptimizedFileReader.instance = new OptimizedFileReader();
    }
    return OptimizedFileReader.instance;
  }

  private static instance: OptimizedFileReader;
  private fileCache = new OptimizedCache<string>(500, 60_000); // 1 minute TTL
  private readQueue: {
    path: string;
    resolve: (content: string) => void;
    reject: (error: Error) => void;
  }[] = [];
  private isProcessing = false;
  private readonly BATCH_SIZE = 50;
  private readonly MAX_CONCURRENT_READS = 10;

  public async readFile(filePath: string): Promise<string> {
    // Check cache first
    const cached = this.fileCache.get(filePath);
    if (cached !== undefined) {
      return cached;
    }

    // Add to queue for batch processing
    return new Promise((resolve, reject) => {
      this.readQueue.push({ path: filePath, reject, resolve });
      // eslint-disable-next-line @typescript-eslint/no-floating-promises -- fire-and-forget queue draining; errors are handled inside processQueue
      this.processQueue();
    });
  }

  public clearCache(): void {
    this.fileCache.clear();
  }

  public getCacheStats(): {
    hitCount: number;
    hitRate: number;
    missCount: number;
    size: number;
  } {
    return this.fileCache.getStats();
  }

  private async processQueue(): Promise<void> {
    if (this.isProcessing || this.readQueue.length === 0) {
      return;
    }

    this.isProcessing = true;

    while (this.readQueue.length > 0) {
      const batch = this.readQueue.splice(0, this.BATCH_SIZE);

      // Process batch in parallel with concurrency limit
      const chunks = this.chunkArray(batch, this.MAX_CONCURRENT_READS);

      for (const chunk of chunks) {
        // eslint-disable-next-line no-await-in-loop -- sequential chunk processing for concurrency control
        await Promise.allSettled(
          chunk.map(async ({ path: filePath, reject, resolve }) => {
            try {
              const content = await readFile(filePath, 'utf8');
              this.fileCache.set(filePath, content);
              resolve(content);
            } catch (error) {
              reject(error instanceof Error ? error : new Error(String(error)));
            }
          }),
        );
      }
    }

    this.isProcessing = false;
  }

  private chunkArray<T>(array: T[], chunkSize: number): T[][] {
    const chunks: T[][] = [];
    for (let index = 0; index < array.length; index += chunkSize) {
      chunks.push(array.slice(index, index + chunkSize));
    }
    return chunks;
  }
}

// Optimized dependency analysis with early exit strategies
export class OptimizedDependencyAnalyzer {
  public static getInstance(): OptimizedDependencyAnalyzer {
    if (OptimizedDependencyAnalyzer.instance === undefined) {
      OptimizedDependencyAnalyzer.instance = new OptimizedDependencyAnalyzer();
    }
    return OptimizedDependencyAnalyzer.instance;
  }

  private static instance: OptimizedDependencyAnalyzer;
  private analysisCache = new OptimizedCache<boolean>(2000, 300_000); // 5 minutes TTL
  private dependencyGraphCache = new OptimizedCache<Map<string, Set<string>>>(
    100,
    600_000,
  ); // 10 minutes TTL
  private filePatternCache = new OptimizedCache<RegExp[]>(500, 300_000); // 5 minutes TTL
  private codeTextCache = new Map<string, string | null>();

  // Optimized pattern matching with compiled regex caching
  public getCompiledPatterns(dependency: string): RegExp[] {
    const cacheKey = `patterns:${dependency}`;
    const cached = this.filePatternCache.get(cacheKey);
    if (cached !== undefined) {
      return cached;
    }

    const escaped = dependency.replaceAll(
      /[$()*+.?[\\\]^{|}]/gu,
      String.raw`\$&`,
    );
    // Pre-compute boundary strings to avoid nested template literals
    // (sonarjs/no-nested-template-literals) and to keep Unicode-safe character classes.
    // \[ and \] are valid identity escapes in Unicode regex; \s is the whitespace class.
    const startBoundary = '(?:^|[\\s\'"`({\\[,])';
    // "?" starts a bundler query, as in "normalize.css?inline".
    const endBoundary = '(?:$|[\\s\'"`)}\\],;/?])';
    const patterns = [
      // eslint-disable-next-line security/detect-non-literal-regexp -- pattern from controlled dependency analysis
      new RegExp(`${startBoundary}${escaped}${endBoundary}`, 'gmu'),
      // eslint-disable-next-line security/detect-non-literal-regexp -- pattern from controlled dependency analysis
      new RegExp(String.raw`from\s+['"]${escaped}['"]`, 'gu'),
      // eslint-disable-next-line security/detect-non-literal-regexp -- pattern from controlled dependency analysis
      new RegExp(String.raw`import\s+.*\s+from\s+['"]${escaped}['"]`, 'gu'),
      // eslint-disable-next-line security/detect-non-literal-regexp -- pattern from controlled dependency analysis
      new RegExp(String.raw`require\(['"]${escaped}['"]\)`, 'gu'),
      // eslint-disable-next-line security/detect-non-literal-regexp -- pattern from controlled dependency analysis
      new RegExp(String.raw`import\s+['"]${escaped}['"]`, 'gu'),
      // eslint-disable-next-line security/detect-non-literal-regexp -- pattern from controlled dependency analysis
      new RegExp(String.raw`import\s*\(\s*['"]${escaped}['"]`, 'gu'),
      // eslint-disable-next-line security/detect-non-literal-regexp -- pattern from controlled dependency analysis
      new RegExp(String.raw`(?:require|import)\s*\(?\s*['"]${escaped}!`, 'gu'),
      // eslint-disable-next-line security/detect-non-literal-regexp -- pattern from controlled dependency analysis
      new RegExp(`node_modules/${escaped}/`, 'gu'),
    ];

    this.filePatternCache.set(cacheKey, patterns);
    return patterns;
  }

  // Optimized dependency usage detection with early exit
  public async isDependencyUsedInFile(
    dependency: string,
    filePath: string,
    // context is accepted but unused here — kept for call-site API compatibility
    // with the real isDependencyUsedInFile in helpers.ts, which does use it.
    _context: unknown,
    // Short names (bin names, plugin suffixes) appear as bare identifiers in
    // config files, so those lookups match config files loosely.
    looseConfigFiles = false,
  ): Promise<boolean> {
    const cacheKey = `usage:${looseConfigFiles}:${dependency}:${filePath}`;
    const cached = this.analysisCache.get(cacheKey);
    if (cached !== undefined) {
      return cached;
    }

    try {
      const fileReader = OptimizedFileReader.getInstance();
      const content = await fileReader.readFile(filePath);

      // Early exit for obvious cases
      if (content.length < 10) {
        this.analysisCache.set(cacheKey, false);
        return false;
      }

      // Quick string search before regex
      if (content.length === 0 || !content.includes(dependency)) {
        this.analysisCache.set(cacheKey, false);
        return false;
      }

      const isUsed = this.matchesContent(
        dependency,
        filePath,
        content,
        looseConfigFiles,
      );

      this.analysisCache.set(cacheKey, isUsed);
      return isUsed;
    } catch {
      this.analysisCache.set(cacheKey, false);
      return false;
    }
  }

  // Optimized batch processing with intelligent batching
  public async processFilesInBatches(
    files: string[],
    dependency: string,
    // passed through to isDependencyUsedInFile, which also ignores it
    // (kept for call-site API compatibility with helpers.ts's real version)
    context: unknown,
    onProgress?: (processed: number, total: number) => void,
    looseConfigFiles = false,
  ): Promise<string[]> {
    const results: string[] = [];

    // Dynamic batch size based on file count and memory
    const batchSize = Math.min(
      100,
      Math.max(10, Math.floor(files.length / 10)),
    );

    for (let index = 0; index < files.length; index += batchSize) {
      const batch = files.slice(index, index + batchSize);

      // Process batch in parallel
      const batchPromises = batch.map(async (file) => {
        const isUsed = await this.isDependencyUsedInFile(
          dependency,
          file,
          context,
          looseConfigFiles,
        );
        return isUsed ? file : null;
      });

      // eslint-disable-next-line no-await-in-loop -- sequential batch processing by design; batches are independent but ordered for progress reporting
      const batchResults = await Promise.allSettled(batchPromises);

      // Collect results
      for (const result of batchResults) {
        if (result.status === 'fulfilled' && result.value !== null) {
          results.push(result.value);
        }
      }

      onProgress?.(Math.min(index + batchSize, files.length), files.length);
    }

    return results;
  }

  public clearCaches(): void {
    this.analysisCache.clear();
    this.dependencyGraphCache.clear();
    this.filePatternCache.clear();
    this.codeTextCache.clear();
  }

  public getCacheStats(): {
    analysis: {
      hitCount: number;
      hitRate: number;
      missCount: number;
      size: number;
    };
    dependencyGraph: {
      hitCount: number;
      hitRate: number;
      missCount: number;
      size: number;
    };
    filePatterns: {
      hitCount: number;
      hitRate: number;
      missCount: number;
      size: number;
    };
  } {
    return {
      analysis: this.analysisCache.getStats(),
      dependencyGraph: this.dependencyGraphCache.getStats(),
      filePatterns: this.filePatternCache.getStats(),
    };
  }

  private matchesContent(
    dependency: string,
    filePath: string,
    content: string,
    looseConfigFiles: boolean,
  ): boolean {
    const text = getSearchText(
      filePath,
      content,
      looseConfigFiles,
      this.codeTextCache,
    );
    return this.getCompiledPatterns(dependency).some((pattern) => {
      // the g flag advances lastIndex across calls
      pattern.lastIndex = 0;
      return pattern.test(text);
    });
  }
}

// Memory-optimized string operations
// eslint-disable-next-line @typescript-eslint/no-extraneous-class -- static factory pattern; preserved for API compatibility with optimizations export
export class StringOptimizer {
  public static intern(string_: string): string {
    if (string_.length < 3) {
      return string_;
    } // Don't pool very short strings

    const pooled = StringOptimizer.STRING_POOL.get(string_);
    if (pooled !== undefined) {
      return pooled;
    }

    if (StringOptimizer.STRING_POOL.size >= StringOptimizer.MAX_POOL_SIZE) {
      // Clear oldest entries (simple LRU approximation)
      const entries = Array.from(StringOptimizer.STRING_POOL.entries());
      const toRemove = entries.slice(
        0,
        Math.floor(StringOptimizer.MAX_POOL_SIZE / 4),
      );
      toRemove.forEach(([key]) => {
        StringOptimizer.STRING_POOL.delete(key);
      });
    }

    StringOptimizer.STRING_POOL.set(string_, string_);
    return string_;
  }

  public static clearPool(): void {
    StringOptimizer.STRING_POOL.clear();
  }

  public static getPoolStats(): { maxSize: number; size: number } {
    return {
      maxSize: StringOptimizer.MAX_POOL_SIZE,
      size: StringOptimizer.STRING_POOL.size,
    };
  }

  private static readonly STRING_POOL = new Map<string, string>();
  private static readonly MAX_POOL_SIZE = 1000;
}

// Optimized file system operations
export class OptimizedFileSystem {
  public static getInstance(): OptimizedFileSystem {
    if (OptimizedFileSystem.instance === undefined) {
      OptimizedFileSystem.instance = new OptimizedFileSystem();
    }
    return OptimizedFileSystem.instance;
  }

  private static instance: OptimizedFileSystem;
  private dirCache = new OptimizedCache<string[]>(100, 60_000); // 1 minute TTL
  private statCache = new OptimizedCache<Stats>(500, 30_000); // 30 seconds TTL

  public async readDirectory(directoryPath: string): Promise<string[]> {
    const cached = this.dirCache.get(directoryPath);
    if (cached !== undefined) {
      return cached;
    }

    try {
      const entries = await readdir(directoryPath, { withFileTypes: true });
      const files = entries
        .filter((entry) => entry.isFile())
        .map((entry) => join(directoryPath, entry.name));

      this.dirCache.set(directoryPath, files);
      return files;
    } catch {
      this.dirCache.set(directoryPath, []);
      return [];
    }
  }

  public async getFileStats(filePath: string): Promise<Stats | null> {
    const cached = this.statCache.get(filePath);
    if (cached !== undefined) {
      return cached;
    }

    try {
      const stats = await stat(filePath);
      this.statCache.set(filePath, stats);
      return stats;
    } catch {
      return null;
    }
  }

  public clearCaches(): void {
    this.dirCache.clear();
    this.statCache.clear();
  }

  public getCacheStats(): {
    directories: {
      hitCount: number;
      hitRate: number;
      missCount: number;
      size: number;
    };
    stats: {
      hitCount: number;
      hitRate: number;
      missCount: number;
      size: number;
    };
  } {
    return {
      directories: this.dirCache.getStats(),
      stats: this.statCache.getStats(),
    };
  }
}

// Performance monitoring and metrics
export class PerformanceMonitor {
  public static getInstance(): PerformanceMonitor {
    if (PerformanceMonitor.instance === undefined) {
      PerformanceMonitor.instance = new PerformanceMonitor();
    }
    return PerformanceMonitor.instance;
  }

  private static instance: PerformanceMonitor;
  private metrics = new Map<
    string,
    { count: number; totalTime: number; avgTime: number }
  >();
  private startTimes = new Map<string, number>();

  public startTimer(operation: string): void {
    // eslint-disable-next-line compat/compat -- Node.js only, not a browser app
    this.startTimes.set(operation, performance.now());
  }

  public endTimer(operation: string): number {
    const startTime = this.startTimes.get(operation);
    if (startTime === undefined) {
      return 0;
    }

    // eslint-disable-next-line compat/compat -- Node.js only, not a browser app
    const duration = performance.now() - startTime;
    this.startTimes.delete(operation);

    const existing = this.metrics.get(operation);
    if (existing === undefined) {
      this.metrics.set(operation, {
        avgTime: duration,
        count: 1,
        totalTime: duration,
      });
    } else {
      existing.count++;
      existing.totalTime += duration;
      existing.avgTime = existing.totalTime / existing.count;
    }

    return duration;
  }

  public getMetrics(): Map<
    string,
    { count: number; totalTime: number; avgTime: number }
  > {
    return new Map(this.metrics);
  }

  public reset(): void {
    this.metrics.clear();
    this.startTimes.clear();
  }

  public logSummary(): void {
    // eslint-disable-next-line no-console -- logSummary's entire purpose is to print perf metrics
    console.log('\nPerformance Metrics:');
    // eslint-disable-next-line no-console -- logSummary's entire purpose is to print perf metrics
    console.log('========================');

    for (const [operation, stats] of this.metrics.entries()) {
      // eslint-disable-next-line no-console -- logSummary's entire purpose is to print perf metrics
      console.log(`${operation}:`);
      // eslint-disable-next-line no-console -- logSummary's entire purpose is to print perf metrics
      console.log(`  Count: ${stats.count}`);
      // eslint-disable-next-line no-console -- logSummary's entire purpose is to print perf metrics
      console.log(`  Total Time: ${stats.totalTime.toFixed(2)}ms`);
      // eslint-disable-next-line no-console -- logSummary's entire purpose is to print perf metrics
      console.log(`  Average Time: ${stats.avgTime.toFixed(2)}ms`);
      // eslint-disable-next-line no-console -- logSummary's entire purpose is to print perf metrics
      console.log('');
    }
  }
}

// Memory usage optimization
export class MemoryOptimizer {
  public static getInstance(): MemoryOptimizer {
    if (MemoryOptimizer.instance === undefined) {
      MemoryOptimizer.instance = new MemoryOptimizer();
    }
    return MemoryOptimizer.instance;
  }

  private static instance: MemoryOptimizer;
  private gcThreshold = 100 * 1024 * 1024; // 100MB
  private lastGcTime = 0;
  private readonly GC_INTERVAL = 30_000; // 30 seconds

  public checkMemoryUsage(): {
    used: number;
    total: number;
    shouldGC: boolean;
  } {
    const usage = process.memoryUsage();
    const used = usage.heapUsed;
    const total = usage.heapTotal;
    const now = Date.now();

    const shouldGC =
      used > this.gcThreshold && now - this.lastGcTime > this.GC_INTERVAL;

    if (shouldGC) {
      this.lastGcTime = now;
      if (globalThis.gc !== undefined) {
        globalThis.gc();
      }
    }

    return { shouldGC, total, used };
  }

  public optimizeForLargeProjects(): void {
    // Increase GC threshold for large projects
    this.gcThreshold = 200 * 1024 * 1024; // 200MB
  }

  public getMemoryStats(): {
    arrayBuffers: number;
    external: number;
    heapTotal: number;
    heapUsed: number;
    rss: number;
  } {
    const usage = process.memoryUsage();
    return {
      arrayBuffers: usage.arrayBuffers,
      external: usage.external,
      heapTotal: usage.heapTotal,
      heapUsed: usage.heapUsed,
      rss: usage.rss,
    };
  }
}

// Export all optimizations
export const optimizations = {
  MemoryOptimizer,
  OptimizedCache,
  OptimizedDependencyAnalyzer,
  OptimizedFileReader,
  OptimizedFileSystem,
  PerformanceMonitor,
  StringOptimizer,
};
