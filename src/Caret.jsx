// Open and closed marker, a drawn chevron. "menu" points down at rest.
export default function Caret({ open, menu = false }) {
    return <i className={`t-chev${open || menu ? " t-chev--down" : ""}`} aria-hidden="true" />;
}
