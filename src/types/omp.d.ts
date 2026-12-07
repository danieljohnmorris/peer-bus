declare module "@oh-my-pi/pi-coding-agent" {
	export interface ExtensionModel {
		id: string;
		provider?: string;
	}

	export interface ExtensionSessionManager {
		getSessionId(): string;
		getCwd(): string | null;
		getEntries?(): readonly unknown[];
	}

	export interface ExtensionUI {
		notify(message: string, level?: "info" | "warning" | "error"): void;
	}

	export interface ExtensionContext {
		cwd?: string | null;
		model?: ExtensionModel | null;
		sessionManager: ExtensionSessionManager;
		ui: ExtensionUI;
	}

	export interface ExtensionSendMessageOptions {
		triggerTurn?: boolean;
		deliverAs?: "steer" | "followUp" | "nextTurn";
	}

	export interface ExtensionCustomMessage {
		customType: string;
		content: string;
		display?: boolean;
		attribution?: "agent" | "user" | "system";
	}

	export interface ExtensionToolDef<TParams = any> {
		name: string;
		label?: string;
		description: string;
		parameters: unknown;
		execute: (
			callId: string,
			params: TParams,
			signal?: AbortSignal,
			update?: unknown,
			ctx?: ExtensionContext,
		) => Promise<{
			content: Array<{ type: "text"; text: string }>;
			details?: Record<string, unknown>;
		}>;
	}

	export interface ExtensionCommandDef {
		description: string;
		handler: (args: string, ctx: ExtensionContext) => Promise<void> | void;
	}

	export interface ExtensionLogger {
		debug(message: string): void;
		info(message: string): void;
		warn(message: string): void;
		error?(message: string): void;
	}

	export interface ExtensionAPI {
		logger: ExtensionLogger;
		zod: {
			object(shape: Record<string, unknown>): any;
			string(): any;
			number(): any;
			boolean(): any;
			array(item: unknown): any;
			record(value: unknown): any;
			unknown(): any;
			enum(values: readonly [string, ...string[]]): any;
		};
		sendMessage(message: ExtensionCustomMessage, options?: ExtensionSendMessageOptions): void;
		registerTool<TParams = any>(tool: ExtensionToolDef<TParams>): void;
		registerCommand(name: string, command: ExtensionCommandDef): void;
		on(event: string, handler: (event: unknown, ctx: ExtensionContext) => Promise<void> | void): void;
	}
}

declare namespace Bun {
	interface BuildConfig {
		entrypoints: string[];
		outdir?: string;
		target?: "browser" | "bun" | "node";
		format?: "esm" | "cjs" | "iife";
		minify?: boolean;
		sourcemap?: "none" | "inline" | "external" | "linked" | boolean;
		external?: string[];
		[key: string]: unknown;
	}
	interface BuildOutput {
		success: boolean;
		outputs: Array<{ path: string; size?: number; text(): Promise<string> }>;
		logs: Array<{ message?: string; [key: string]: unknown }>;
	}
	function build(config: BuildConfig): Promise<BuildOutput>;
	function which(name: string): string | null;
}
