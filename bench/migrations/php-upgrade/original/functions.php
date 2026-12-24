<?php
// Functions and syntax that later versions removed: split, each, create_function, $text{0} and get_magic_quotes_gpc.
function read_prices($file) {
    $rows = array();
    foreach (array_slice(file($file, FILE_IGNORE_NEW_LINES), 1) as $line) {
        list($code, $name, $price) = split(';', $line);
        $rows[$code] = array('name' => $name, 'price' => (float) $price);
    }
    return $rows;
}

function by_price($rows) {
    uasort($rows, create_function('$a, $b', 'return $a["price"] > $b["price"];'));
    return $rows;
}

function clean($text) {
    return trim(get_magic_quotes_gpc() ? stripslashes($text) : $text);
}

function total($rows, $quantities) {
    $sum = 0;
    reset($quantities);
    while (list($code, $quantity) = each($quantities)) {
        if (isset($rows[$code])) $sum += $rows[$code]['price'] * $quantity;
    }
    return $sum;
}

function initial($name) {
    return $name{0};
}
