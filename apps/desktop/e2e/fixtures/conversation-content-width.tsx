import { MessageFeed } from "@tengen-agent/theme-ui/chat/MessageFeedView";
import { MessageFeedLayout } from "@tengen-agent/theme-ui/chat/MessageFeedLayoutView";
import { MessageListFooter, SuggestionBubblesView } from "@tengen-agent/theme-ui/chat";
import { createInstance } from "i18next";
import { useContext, useState } from "react";
import { createRoot } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { ChatContentBand } from "../../src/renderer/domains/conversation/components/chat-view/ChatContentBand";
import { ChatContentLayoutContext } from "../../src/renderer/domains/conversation/components/chat-view/chat-content-width";
import { inputBarContentWidthClassName } from "../../src/renderer/domains/conversation/components/input-bar/input-bar-layout";
import { MessageTimeline } from "../../src/renderer/domains/conversation/components/message-list/MessageTimeline";
import { useMessageFeedScrollModel } from "../../src/renderer/shared/components/message-feed/useMessageFeedScrollModel";
import { createConversationAgentMessage, createConversationUserMessage } from "../../src/renderer/shared/conversation/message-factories";
import chat from "../../src/shared/i18n/locales/en/chat.json";
import "../../src/renderer/styles.css";

const history = Array.from({ length: 80 }, (_, index) => createConversationAgentMessage({
	blocks: [],
	id: `Message ${index + 1}`,
	text: "A long assistant reply needs to wrap at a different place when the available content width changes. ".repeat(9 + index % 4),
}));

const singleTurn = [
	createConversationUserMessage({ id: "Question", text: "Explain this change" }),
	createConversationAgentMessage({ id: "Answer", text: "The answer spans many screens. ".repeat(800), blocks: [] }),
];

function Transcript({ id }: { readonly id: string }) {
	const messages = id === "second" ? singleTurn : history;
	const layout = useContext(ChatContentLayoutContext);
	const scroll = useMessageFeedScrollModel({
		items: messages,
		active: false,
		resetKey: id,
		rememberVisibleItem: layout !== null,
		layoutResizing: layout?.resizing,
	});
	return (
		<MessageFeed.Root>
			<MessageFeedLayout.Frame aria-label="Transcript">
				<MessageFeedLayout.Virtualizer asChild>
					<MessageFeed.VirtualList
						items={messages}
						scrollerRef={scroll.scrollerRef}
						virtuosoRef={scroll.virtuosoRef}
						followOutput={scroll.followOutput}
						atBottomStateChange={scroll.onAtBottomChange}
						totalListHeightChanged={scroll.onTotalListHeightChange}
						initialTopMostItemIndex={scroll.initialTopMostItemIndex}
						restoreStateFrom={scroll.restoreStateFrom}
					>
						{(message) => <article className="pb-3" aria-label={message.id}>{message.text}</article>}
					</MessageFeed.VirtualList>
				</MessageFeedLayout.Virtualizer>
				<MessageFeed.Footer>
					<MessageListFooter.Root aria-label="Status">Answer complete</MessageListFooter.Root>
					<SuggestionBubblesView suggestions={["Suggested reply"]} sendTooltip="Send" onSend={() => {}} />
				</MessageFeed.Footer>
				<MessageFeedLayout.LeftRail>
					<MessageFeedLayout.RailContent>
						<MessageTimeline activeMessageIndex={1} messages={messages} onNavigate={scroll.scrollToItem} />
					</MessageFeedLayout.RailContent>
				</MessageFeedLayout.LeftRail>
			</MessageFeedLayout.Frame>
		</MessageFeed.Root>
	);
}

function Fixture() {
	const [panelOpen, setPanelOpen] = useState(false);
	const [session, setSession] = useState("first");
	return (
		<main className="flex h-dvh flex-col" data-header-overlay={session === "second" || undefined}>
			<header className="flex shrink-0 gap-4">
				<button type="button" onClick={() => setPanelOpen((open) => !open)}>Toggle activity panel</button>
				<button type="button" onClick={() => setSession(session === "first" ? "second" : "first")}>Switch session</button>
			</header>
			<div className="flex min-h-0 flex-1">
				<div className="flex min-w-0 flex-1 flex-col">
					<ChatContentBand>
						<Transcript key={session} id={session} />
						<textarea aria-label="Composer" className={`mx-auto h-20 w-full shrink-0 ${inputBarContentWidthClassName("message")}`} />
					</ChatContentBand>
					<section aria-label="Terminal" className="h-8 shrink-0" />
				</div>
				{panelOpen ? <aside aria-label="Activity panel" className="w-[420px] shrink-0" /> : null}
			</div>
		</main>
	);
}

const element = document.getElementById("root");
if (!element) throw new Error("Missing conversation width fixture root");
const i18n = createInstance();
void i18n.init({ lng: "en", ns: ["chat"], resources: { en: { chat } } }).then(() => {
	createRoot(element).render(<I18nextProvider i18n={i18n}><Fixture /></I18nextProvider>);
});
