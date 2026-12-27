import { useEffect } from "react";
import "./HowTo.css";
import { useMobileBack } from "./mobile/backStack";
import { IS_MOBILE } from "./platform";

export const HELP_PAGES = [
    {
        tab: null,
        title: "Welcome to Toast!",
        body: "Toast is a home for managing and tracking your language learning. Set up study plans to work through each day, and let Toast keep track of the rest.",
    },
    {
        tab: "plans",
        title: "Plans",
        body: "A plan is one language subject, like a learning goal or an academic class. Fill it with todo list items that repeat on the days you pick, each with categories describing the language skills it targets, like reading or listening. Link your decks to a plan for daily SRS review of flashcards. Finally, add your outside learning resources like textbooks, websites, and apps for quick reference. You can tag a todo with the decks, notebooks, and resources it uses, so they're always easily accessible while studying.",
    },
    {
        tab: "decks",
        title: "Decks",
        body: IS_MOBILE
            ? "Decks hold your flashcards. Make your own cards with images and audio. Link a deck to a plan and set how many new and review cards you want per day. Adaptive ease makes sure the cards you frequently get wrong come back sooner than the cards you find easy."
            : "Decks hold your flashcards. Make your own cards with images and audio, or import them from Anki, CSV or JSON files. Link a deck to a plan and set how many new and review cards you want per day. Adaptive ease makes sure the cards you frequently get wrong come back sooner than the cards you find easy. While studying, you can press Space to flip a card and use the number keys 1 to 4 to rate it.",
    },
    {
        tab: "notebooks",
        title: "Notebooks",
        body: "Notebooks are for writing things down. Keep pages of notes with images, record audio right onto a page, and format your pages however you'd like. Tag a notebook on a todo to refer to it while you study.",
    },
    {
        tab: "stats",
        title: "Stats",
        body: `Stats shows your study statistics plan by plan. Charts break down your sessions and let you see what you spend your time on. Charts track retention, cards learned, todos done, study time, and your streaks. Every deck session and completed todo is logged ${IS_MOBILE ? "in the Todos and Decks tabs" : "at the bottom"}, where you can delete anything you don't want counted and edit the details of your todos. Keep in mind stats persist even if the data they relate to is deleted.`,
    },
    {
        tab: "togo",
        title: "Toast to Go",
        body: IS_MOBILE
            ? "Toast to Go carries your data between your phone and your computers. Push a copy when you finish on one device, then pull it down on another using your ID. Pulling replaces everything on that device instead of combining the two, so always push from the one you used last. If you pull by mistake, you can restore the data you had before it. You can save the IDs you pull from often. Keep in mind that you cannot pull packages with a newer version number or with a date from the future."
            : "Toast to Go carries your data between your devices. Push a copy when you finish on one device, then pull it down on another using your ID. Pulling replaces everything on that device instead of combining the two, so always push from the one you used last. If you pull by mistake, you can restore the data you had before it. You can save the IDs you pull from often, and choose whether Toast offers to push whenever you close the app. Keep in mind that you cannot pull packages with a newer version number or with a date from the future.",
    },
    {
        tab: "home",
        title: "Home",
        body: IS_MOBILE
            ? "The Home page brings it all together. Each day your plans show how many todos and cards are due, and opening one lets you check todos off, study your decks, and time your sessions. Anything extra you did can be logged too. If desired, Toast will automatically start a new day when it opens past the time picked in Settings (the cog at the top). At any point past midnight, however, you can tap the refresh button next to the date to update it mid session or before that time."
            : 'The Home page brings it all together. Each day your plans show how many todos and cards are due, and opening one lets you check todos off, study your decks, and time your sessions. Anything extra you did can be logged too. If desired, Toast will automatically start a new day when it opens past the time picked in Settings (the cog in the bottom left). At any point past midnight, however, you can click the "Refresh Date" button to update the date mid session or before that time.',
    },
    {
        tab: null,
        title: "Acknowledgement",
        body: <>Big thanks to Bryana for creating all of the toast icons. Toast is dedicated to my dear aunt Michele, who gave me my love for learning different languages. I will always cherish the memories we had together.<br /><br />Love, Oppa.</>,
    },
];

export default function HowTo({ page, setPage, onClose }) {
    useMobileBack(true, onClose);
    const p = HELP_PAGES[page];
    const last = page === HELP_PAGES.length - 1;

    useEffect(() => {
        function onKey(e) {
            if (e.key === "ArrowRight" && !last) setPage(page + 1);
            if (e.key === "ArrowLeft" && page > 0) setPage(page - 1);
            if (e.key === "Escape") onClose();
        }
        window.addEventListener("keydown", onKey);
        return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- setPage and onClose are setters from App
    }, [page, last]);

    return (
        <div className="howto-overlay">
            <div className="howto-card">
                <button className="howto-close" onClick={onClose} title="Close">×</button>
                <div className="howto-title">{p.title}</div>
                <div className="howto-body">{p.body}</div>
                <div className="howto-nav">
                    <button className="howto-arrow" onClick={() => setPage(page - 1)} disabled={page === 0}>‹</button>
                    <span className="howto-count">{page + 1} / {HELP_PAGES.length}</span>
                    {last
                        ? <button className="primary howto-done" onClick={onClose}>Done</button>
                        : <button className="howto-arrow" onClick={() => setPage(page + 1)}>›</button>}
                </div>
            </div>
        </div>
    );
}
