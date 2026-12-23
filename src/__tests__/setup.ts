import '@testing-library/jest-dom';

// jsdom에는 <dialog>를 여닫는 함수가 없다. 열렸는지만 흉내 낸다.
if (typeof HTMLDialogElement !== 'undefined') {
    HTMLDialogElement.prototype.showModal = function () {
        this.open = true;
    };
    HTMLDialogElement.prototype.show = function () {
        this.open = true;
    };
    HTMLDialogElement.prototype.close = function () {
        this.open = false;
    };
}
