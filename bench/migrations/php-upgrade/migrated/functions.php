<?php
function read_prices($file) {
    $rows = array();
    foreach (array_slice(file($file, FILE_IGNORE_NEW_LINES), 1) as $line) {
        list($code, $name, $price) = explode(';', $line);
        $rows[$code] = array('name' => $name, 'price' => (float) $price);
    }
    return $rows;
}

function by_price($rows) {
    uasort($rows, fn ($a, $b) => $a['price'] <=> $b['price']);
    return $rows;
}

function clean($text) {
    return trim($text);
}

function total($rows, $quantities) {
    $sum = 0;
    foreach ($quantities as $code => $quantity) {
        // PHP 5 read a text that is not a number as 0; PHP 8 stops with an error.
        if (isset($rows[$code])) $sum += $rows[$code]['price'] * (float) $quantity;
    }
    return $sum;
}

function initial($name) {
    return $name[0];
}
